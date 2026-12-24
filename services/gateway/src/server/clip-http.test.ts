import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  DROP_GRANT_PARAM,
  dropLinksUrl,
  dropViewerPath,
  parseDropReviewGrant,
  type Principal,
} from '@farmslot/protocol';

import {
  clearClipsForTests,
  dropList,
  dropPush,
  reloadClipsForTests,
  setClipsDirForTests,
} from '../methods/clip.js';
import { createGatewayAuthRuntime, initializeGatewayIdentity } from '../security/auth.js';

import {
  createDropArtifactGrants,
  DROP_ARTIFACT_VIEWER_CSP,
  dropArtifactContentCsp,
  isDropHttpRoute,
  serveDropHttpRequest,
} from './clip-http.js';

const adminPrincipal: Principal = {
  id: 'farm-automation',
  subject: { type: 'service', displayName: 'farm-automation' },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
};

/** What a preview frame adds to an HTML drop: the first script in the page. */
const LINK_SCRIPT = /<script>[\s\S]*?<\/script>/;

function setupAuthenticatedGateway(t: test.TestContext) {
  const home = mkdtempSync(path.join(tmpdir(), 'farmslot-clip-http-home-'));
  const clipsDir = mkdtempSync(path.join(tmpdir(), 'farmslot-clip-http-store-'));
  setClipsDirForTests(clipsDir);

  const runtime = createGatewayAuthRuntime({
    FARMSLOT_HOME: home,
    GATEWAY_HOST: '127.0.0.1',
  });
  initializeGatewayIdentity(runtime, { host: '127.0.0.1' });

  const admin = runtime.writer.createPrincipal({ type: 'service', displayName: 'clip-admin' }, [
    { role: 'admin', scope: { kind: 'global' } },
  ]);
  const adminToken = runtime.writer.issueCredential(admin.id, 'admin-client').secret;

  const operator = runtime.writer.createPrincipal(
    { type: 'service', displayName: 'clip-operator' },
    [{ role: 'operator', scope: { kind: 'global' } }],
  );
  const operatorToken = runtime.writer.issueCredential(operator.id, 'operator-client').secret;

  let currentNow = 1_700_000_000_000;
  const grants = createDropArtifactGrants(() => currentNow);

  const server = createServer((req, res) => {
    void serveDropHttpRequest(req, res, runtime, grants);
  });

  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    clearClipsForTests();
    setClipsDirForTests(undefined);
    rmSync(clipsDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  return {
    server,
    clipsDir,
    adminToken,
    operatorToken,
    advanceMs(ms: number) {
      currentNow += ms;
    },
  };
}

async function listen(server: ReturnType<typeof createServer>): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

test('isDropHttpRoute matches /drops/* and /api/drops/* only', () => {
  assert.equal(isDropHttpRoute('/api/drops/farm-board/content'), true);
  assert.equal(isDropHttpRoute('/api/drops/farm-board/grant'), true);
  assert.equal(isDropHttpRoute('/api/drops/farm-board/review'), true);
  assert.equal(isDropHttpRoute('/drops/farm-board'), true);
  assert.equal(isDropHttpRoute('/drops/farm-board?_fs_drop=abc'), true);
  assert.equal(isDropHttpRoute('/api/drops/a/b/content'), false);
  assert.equal(isDropHttpRoute('/drops/'), false);

  assert.equal(isDropHttpRoute('/api/file?slotId=1'), false);
  // The removed `/clips/*` and `/api/clips/*` aliases are no longer drop routes.
  assert.equal(isDropHttpRoute('/api/clips/farm-board/content'), false);
  assert.equal(isDropHttpRoute('/api/clips/farm-board/grant'), false);
  assert.equal(isDropHttpRoute('/clips/farm-board'), false);
});

test('enforces admin auth, strict sandbox CSP headers, grant expiry, and XSS escaping', async (t) => {
  const { server, adminToken, operatorToken, advanceMs } = setupAuthenticatedGateway(t);
  const baseUrl = await listen(server);

  const htmlPayload =
    '<!doctype html><html><body><h1>Board</h1><script>window.x=1</script></body></html>';
  const { drop: clip } = dropPush(adminPrincipal, {
    label: 'Board <script>alert(1)</script>',
    source: 'lead',
    sourceKind: 'copilot',
    tags: ['ops', 'daily'],
    slug: 'farm-board',
    artifact: {
      contentBase64: Buffer.from(htmlPayload, 'utf8').toString('base64'),
      contentType: 'text/html',
      fileName: 'board.html',
    },
  });

  // Unauthenticated access is rejected (401).
  const unauthContent = await fetch(`${baseUrl}/api/drops/${clip.id}/content`);
  assert.equal(unauthContent.status, 401);
  const unauthViewer = await fetch(`${baseUrl}/drops/farm-board`);
  assert.equal(unauthViewer.status, 401);

  // Non-admin operator is forbidden (403).
  const opContent = await fetch(`${baseUrl}/api/drops/${clip.id}/content`, {
    headers: { Authorization: `Bearer ${operatorToken}` },
  });
  assert.equal(opContent.status, 403);

  // Traversal / malformed identifiers are rejected immediately with 400.
  const badKey = await fetch(`${baseUrl}/api/drops/..%2Fsecret/content`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(badKey.status, 400);

  // Admin Bearer token succeeds on content endpoint with strict sandbox CSP + nosniff + no-store.
  const contentRes = await fetch(`${baseUrl}/api/drops/farm-board/content`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(contentRes.status, 200);
  assert.equal(contentRes.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(contentRes.headers.get('content-security-policy'), dropArtifactContentCsp());
  assert.equal(contentRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(contentRes.headers.get('cache-control'), 'private, no-store');
  assert.equal(contentRes.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(await contentRes.text(), htmlPayload);

  // Admin Bearer token on viewer shell renders escaped title + sandboxed iframe with fresh content grant.
  const viewerRes = await fetch(`${baseUrl}/drops/farm-board`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(viewerRes.status, 200);
  assert.equal(viewerRes.headers.get('content-security-policy'), DROP_ARTIFACT_VIEWER_CSP);
  assert.equal(viewerRes.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(viewerRes.headers.get('x-content-type-options'), 'nosniff');
  const viewerHtml = await viewerRes.text();
  assert.match(viewerHtml, /Board &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(viewerHtml, /<script>alert\(1\)<\/script>/);
  assert.match(
    viewerHtml,
    /<iframe class="frame" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" src="\/api\/drops\//,
  );
  assert.doesNotMatch(viewerHtml, /allow-same-origin/);
  assert.match(dropArtifactContentCsp(), /allow-popups allow-popups-to-escape-sandbox/);
  assert.doesNotMatch(dropArtifactContentCsp(), /allow-same-origin/);

  // Extract iframe src grant URL and verify it loads content without cookies or Authorization header.
  const srcMatch = /src="(\/api\/drops\/[^"]+)"/.exec(viewerHtml);
  assert.ok(srcMatch, 'expected signed iframe src');
  const iframeRes = await fetch(`${baseUrl}${srcMatch[1]!.replaceAll('&amp;', '&')}`);
  assert.equal(iframeRes.status, 200);
  assert.equal(iframeRes.headers.get('content-security-policy'), dropArtifactContentCsp());
  assert.equal((await iframeRes.text()).replace(LINK_SCRIPT, ''), htmlPayload);

  // POST /api/drops/:id/grant issues short-lived signed contentUrl + viewerUrl.
  const grantRes = await fetch(`${baseUrl}/api/drops/farm-board/grant`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(grantRes.status, 201);
  const grant = (await grantRes.json()) as { contentUrl: string; viewerUrl: string };
  assert.ok(grant.contentUrl.includes(`${DROP_GRANT_PARAM}=`));
  assert.ok(grant.viewerUrl.includes(`${DROP_GRANT_PARAM}=`));

  // Viewer grant works without headers, and fails if used on content endpoint (scope bound!).
  const grantedViewer = await fetch(`${baseUrl}${grant.viewerUrl}`);
  assert.equal(grantedViewer.status, 200);
  const viewerToken = new URL(grant.viewerUrl, baseUrl).searchParams.get(DROP_GRANT_PARAM)!;
  const wrongScope = await fetch(
    `${baseUrl}/api/drops/${clip.id}/content?${DROP_GRANT_PARAM}=${encodeURIComponent(viewerToken)}`,
  );
  assert.equal(wrongScope.status, 401);

  // Expired grant is rejected (401).
  advanceMs(16 * 60 * 1000);
  const expiredRes = await fetch(`${baseUrl}${grant.contentUrl}`);
  assert.equal(expiredRes.status, 401);
});

test('viewer escapes markdown artifacts and renders image artifacts safely', async (t) => {
  const { server, adminToken } = setupAuthenticatedGateway(t);
  const baseUrl = await listen(server);

  const md = dropPush(adminPrincipal, {
    label: 'Release Notes',
    artifact: {
      contentBase64: Buffer.from('# Hello\n<img src=x onerror=alert(1)>', 'utf8').toString(
        'base64',
      ),
      contentType: 'text/markdown',
      fileName: 'notes.md',
    },
  }).drop;

  const mdViewer = await fetch(`${baseUrl}/drops/${md.id}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(mdViewer.status, 200);
  const mdHtml = await mdViewer.text();
  assert.match(mdHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(mdHtml, /<img src=x/);

  // Minimal 1x1 PNG bytes.
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
    'base64',
  );
  const img = dropPush(adminPrincipal, {
    label: 'Screenshot',
    artifact: {
      contentBase64: pngBytes.toString('base64'),
      contentType: 'image/png',
      fileName: 'shot.png',
    },
  }).drop;

  const imgViewer = await fetch(`${baseUrl}/drops/${img.id}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(imgViewer.status, 200);
  assert.match(await imgViewer.text(), /<img class="img-view" src="\/api\/drops\//);
});

test('canonical /drops/* and /api/drops/* routes serve artifacts and scoped grants identically', async (t) => {
  const { server, adminToken, operatorToken, advanceMs } = setupAuthenticatedGateway(t);
  const baseUrl = await listen(server);

  const htmlPayload = '<!doctype html><html><body><h1>Live Drop Board</h1></body></html>';
  const { drop } = dropPush(adminPrincipal, {
    label: 'Live Drop Board',
    source: 'lead',
    sourceKind: 'copilot',
    tags: ['ops'],
    slug: 'live-drop-board',
    artifact: {
      contentBase64: Buffer.from(htmlPayload, 'utf8').toString('base64'),
      contentType: 'text/html',
      fileName: 'board.html',
    },
  });

  // Unauthenticated and non-admin requests are rejected on /drops/* too.
  assert.equal((await fetch(`${baseUrl}/drops/live-drop-board`)).status, 401);
  assert.equal(
    (
      await fetch(`${baseUrl}/api/drops/${drop.id}/content`, {
        headers: { Authorization: `Bearer ${operatorToken}` },
      })
    ).status,
    403,
  );

  // Admin GET /api/drops/:slug/content and GET /drops/:slug succeed with strict CSP.
  const contentRes = await fetch(`${baseUrl}/api/drops/live-drop-board/content`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(contentRes.status, 200);
  assert.equal(contentRes.headers.get('content-security-policy'), dropArtifactContentCsp());
  assert.equal(await contentRes.text(), htmlPayload);

  const viewerRes = await fetch(`${baseUrl}/drops/live-drop-board`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(viewerRes.status, 200);
  assert.equal(viewerRes.headers.get('content-security-policy'), DROP_ARTIFACT_VIEWER_CSP);
  const viewerHtml = await viewerRes.text();
  assert.match(viewerHtml, /Farmslot Drop<\/title>/);
  assert.match(
    viewerHtml,
    /<iframe class="frame" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" src="\/api\/drops\//,
  );

  // POST /api/drops/:slug/grant issues /api/drops/* and /drops/* grant URLs with _fs_drop.
  const grantRes = await fetch(`${baseUrl}/api/drops/live-drop-board/grant`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(grantRes.status, 201);
  const grant = (await grantRes.json()) as { contentUrl: string; viewerUrl: string };
  assert.ok(grant.contentUrl.startsWith(`/api/drops/${drop.id}/content?${DROP_GRANT_PARAM}=`));
  assert.ok(grant.viewerUrl.startsWith(`/drops/live-drop-board?${DROP_GRANT_PARAM}=`));

  // Only a preview frame gets the link script, after the doctype and under the same policy.
  const framed = await fetch(`${baseUrl}${dropLinksUrl(grant.contentUrl)}`);
  assert.equal(framed.status, 200);
  assert.equal(framed.headers.get('content-security-policy'), dropArtifactContentCsp());
  assert.equal(framed.headers.get('etag'), null);
  const framedHtml = await framed.text();
  assert.match(framedHtml, /^<!doctype html><script>[^<]*farmslot\.drop-links/);
  assert.equal(framedHtml.replace(LINK_SCRIPT, ''), htmlPayload);
  assert.ok(viewerHtml.includes('&amp;links=1"'));
  assert.equal(await (await fetch(`${baseUrl}${grant.contentUrl}`)).text(), htmlPayload);

  // Granted URLs work without auth headers, and scope isolation holds.
  assert.equal((await fetch(`${baseUrl}${grant.contentUrl}`)).status, 200);
  assert.equal((await fetch(`${baseUrl}${grant.viewerUrl}`)).status, 200);
  const viewerToken = new URL(grant.viewerUrl, baseUrl).searchParams.get(DROP_GRANT_PARAM)!;
  const wrongScope = await fetch(
    `${baseUrl}/api/drops/${drop.id}/content?${DROP_GRANT_PARAM}=${encodeURIComponent(viewerToken)}`,
  );
  assert.equal(wrongScope.status, 401);

  // The removed /clips/* and /api/clips/* aliases answer 404 even for an admin.
  for (const legacy of [
    '/clips/live-drop-board',
    `/api/clips/${drop.id}/content`,
    `/api/clips/${drop.id}/content?_fs_clip=${encodeURIComponent(viewerToken)}`,
  ]) {
    const response = await fetch(`${baseUrl}${legacy}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(response.status, 404, legacy);
  }
  const legacyGrant = await fetch(`${baseUrl}/api/clips/live-drop-board/grant`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(legacyGrant.status, 404);

  // Expiry rejects granted URLs cleanly.
  advanceMs(16 * 60 * 1000);
  assert.equal((await fetch(`${baseUrl}${grant.contentUrl}`)).status, 401);
});

test('a stored slug equal to another drop id still opens its own drop, signed in or by grant', async (t) => {
  const { server, clipsDir, adminToken } = setupAuthenticatedGateway(t);
  const baseUrl = await listen(server);
  const headers = { Authorization: `Bearer ${adminToken}` };
  const push = (label: string, slug?: string) =>
    dropPush(adminPrincipal, {
      label,
      slug,
      artifact: {
        contentBase64: Buffer.from(`<p>${label}</p>`).toString('base64'),
        contentType: 'text/html',
      },
    }).drop;
  const other = push('Other drop');
  const own = push('Own drop', 'own-drop');
  // A push refuses such a slug now, so it is written the way an older gateway stored it.
  const index = path.join(clipsDir, 'index.json');
  writeFileSync(index, readFileSync(index, 'utf8').replace('"own-drop"', `"${other.id}"`));
  reloadClipsForTests();
  const stored = dropList().drops.find(({ id }) => id === own.id);
  assert.equal(stored?.slug, other.id);

  const viewer = await fetch(`${baseUrl}${dropViewerPath(stored)}`, { headers });
  assert.equal(viewer.status, 200);
  assert.match(await viewer.text(), /Own drop/);

  const granted = await fetch(`${baseUrl}/api/drops/${own.id}/grant`, { method: 'POST', headers });
  const { viewerUrl } = (await granted.json()) as { viewerUrl: string };
  const signed = await fetch(`${baseUrl}${viewerUrl}`);
  assert.equal(signed.status, 200);
  assert.match(await signed.text(), /Own drop/);
});

test('drop artifact content CSP allows framing from trusted Command Center origins (Desktop, Hosted CC, configured)', async (t) => {
  const { server, adminToken } = setupAuthenticatedGateway(t);
  const baseUrl = await listen(server);
  const previousOrigins = process.env.FARMSLOT_GATEWAY_ALLOWED_ORIGINS;
  t.after(() => {
    if (previousOrigins === undefined) delete process.env.FARMSLOT_GATEWAY_ALLOWED_ORIGINS;
    else process.env.FARMSLOT_GATEWAY_ALLOWED_ORIGINS = previousOrigins;
  });
  process.env.FARMSLOT_GATEWAY_ALLOWED_ORIGINS = 'https://cc.internal.example';

  const { drop } = dropPush(adminPrincipal, {
    label: 'Cross-origin Framed Board',
    slug: 'framed-board',
    artifact: {
      contentBase64: Buffer.from('<!doctype html><h1>Board</h1>', 'utf8').toString('base64'),
      contentType: 'text/html',
      fileName: 'board.html',
    },
  });

  const res = await fetch(`${baseUrl}/api/drops/${drop.id}/content`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(res.status, 200);
  const csp = res.headers.get('content-security-policy') ?? '';
  assert.match(csp, /frame-ancestors 'self'/);
  assert.match(csp, /https:\/\/farmslot\.io/);
  assert.match(csp, /http:\/\/127\.0\.0\.1:\*/);
  assert.match(csp, /http:\/\/localhost:\*/);
  assert.match(csp, /https:\/\/cc\.internal\.example/);
});

test('a static review opens with its own grant, and raw content, live preview and viewer stay the same', async (t) => {
  const { server, adminToken, operatorToken } = setupAuthenticatedGateway(t);
  const baseUrl = await listen(server);
  const source =
    '<!doctype html><h1 onclick="x()">Board</h1><script>window.x=1</script><base href="//evil">';
  const push = (body: string, contentType = 'text/html', slug = 'review-board') =>
    dropPush(adminPrincipal, {
      slug,
      artifact: { contentBase64: Buffer.from(body).toString('base64'), contentType },
    }).drop;
  const { id, artifact } = push(source);
  const admin = { Authorization: `Bearer ${adminToken}` };
  const page = { ...admin, Origin: 'http://localhost:5174' };
  const post = (headers: Record<string, string>, key = id) =>
    fetch(`${baseUrl}/api/drops/${key}/review`, { method: 'POST', headers });
  const raw = async () => {
    const response = await fetch(`${baseUrl}/api/drops/${id}/content`, { headers: admin });
    return [
      response.status,
      response.headers.get('content-security-policy'),
      response.headers.get('etag'),
      await response.text(),
    ];
  };
  const before = await raw();
  assert.deepEqual(before, [200, dropArtifactContentCsp(), `"${artifact!.sha256}"`, source]);

  assert.equal((await post({ Origin: page.Origin })).status, 401);
  assert.equal((await post({ ...page, Authorization: `Bearer ${operatorToken}` })).status, 403);
  assert.equal((await fetch(`${baseUrl}/api/drops/${id}/review?token=${adminToken}`)).status, 401);
  for (const headers of [
    admin,
    { ...admin, Origin: 'null' },
    { ...admin, Origin: 'https://evil.example' },
    { ...admin, Origin: 'http://localhost:5174/path' },
  ])
    assert.equal((await post(headers)).status, 400, JSON.stringify(headers));
  assert.equal((await post(page, push('# Notes', 'text/markdown', 'notes').id)).status, 415);

  const response = await post(page);
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  const grant = parseDropReviewGrant(await response.json());
  assert.ok(grant);
  assert.deepEqual(
    [grant.dropId, grant.sha256, grant.parentOrigin],
    [id, artifact!.sha256, page.Origin],
  );

  const opened = await fetch(`${baseUrl}${grant.reviewUrl}`);
  assert.equal(opened.status, 200);
  assert.equal(opened.headers.get('cache-control'), 'private, no-store');
  assert.equal(opened.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(opened.headers.get('x-content-type-options'), 'nosniff');
  assert.match(
    opened.headers.get('content-security-policy') ?? '',
    /^sandbox allow-scripts; default-src 'none'.*script-src 'sha256-/,
  );
  const copy = await opened.text();
  assert.match(copy, /<h1>Board<\/h1><template><\/template><template><\/template>$/);
  assert.ok(copy.includes(grant.nonce) && !copy.includes(adminToken));

  // No grant opens another scope's route, in either direction.
  const token = new URL(grant.reviewUrl, baseUrl).searchParams.get(DROP_GRANT_PARAM)!;
  const query = (value: string) => `${DROP_GRANT_PARAM}=${encodeURIComponent(value)}`;
  assert.equal((await fetch(`${baseUrl}/api/drops/${id}/content?${query(token)}`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/drops/${id}?${query(token)}`)).status, 401);
  const live = await fetch(`${baseUrl}/api/drops/${id}/grant`, { method: 'POST', headers: admin });
  const { contentUrl } = (await live.json()) as { contentUrl: string };
  const contentToken = new URL(contentUrl, baseUrl).searchParams.get(DROP_GRANT_PARAM)!;
  assert.equal(
    (await fetch(`${baseUrl}/api/drops/${id}/review?${query(contentToken)}`)).status,
    401,
  );

  assert.deepEqual(await raw(), before);
  push('<p>Next version</p>');
  assert.equal((await fetch(`${baseUrl}${grant.reviewUrl}`)).status, 401, 'the version moved on');

  const deep = push('<div>'.repeat(600), 'text/html', 'deep').id;
  const deepGrant = parseDropReviewGrant(await (await post(page, deep)).json());
  assert.ok(deepGrant);
  assert.equal((await fetch(`${baseUrl}${deepGrant.reviewUrl}`)).status, 422, 'nested too deep');
});
