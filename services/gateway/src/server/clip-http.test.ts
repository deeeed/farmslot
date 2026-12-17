import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DROP_GRANT_PARAM, type Principal } from '@farmslot/protocol';

import { clearClipsForTests, dropPush, setClipsDirForTests } from '../methods/clip.js';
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
  assert.equal(await iframeRes.text(), htmlPayload);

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
