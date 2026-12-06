import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  request as httpRequest,
  type ServerResponse,
} from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  buildUiBundleManifest,
  computeUiBundleHash,
  isUiBundleRoute,
  serveStaticUi,
  serveUiBundleRoute,
  STATIC_UI_CSP,
  UI_BUNDLE_FILES_PREFIX,
  UI_BUNDLE_MANIFEST_PATH,
} from './static-ui.js';

async function startTestServer(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolveClose, reject) => {
        server.close((error) => (error ? reject(error) : resolveClose()));
        server.closeAllConnections();
      }),
  };
}

test('UI bundle manifest hashes regular files async, deduplicates concurrent reads, skips symlinks, and serves verified files only', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'farmslot-ui-bundle-'));
  const uiDist = join(dir, 'dist');
  const assets = join(uiDist, 'assets');
  await mkdir(assets, { recursive: true });
  const indexHtml = '<!doctype html><script type="module" src="/assets/app.js"></script>';
  const appJs = 'console.log("farmslot");';
  await writeFile(join(uiDist, 'index.html'), indexHtml);
  await writeFile(join(assets, 'app.js'), appJs);
  await writeFile(
    join(uiDist, 'build-info.json'),
    JSON.stringify({
      commitSha: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
      builtAt: '2026-12-01T08:00:00.000Z',
    }),
  );
  await writeFile(join(dir, 'outside.txt'), 'secret');
  await symlink(join(dir, 'outside.txt'), join(uiDist, 'escape.txt'));

  const server = await startTestServer((req, res) => {
    if (isUiBundleRoute(req.url)) {
      void serveUiBundleRoute(req, res, { uiDistDir: uiDist, repoRoot: dir });
      return;
    }
    res.writeHead(404);
    res.end('fallthrough');
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Concurrent manifest requests deduplicate cleanly and return identical serialized JSON.
  const [r1, r2] = await Promise.all([
    fetch(`${server.origin}${UI_BUNDLE_MANIFEST_PATH}`),
    fetch(`${server.origin}${UI_BUNDLE_MANIFEST_PATH}`),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  const [t1, t2] = await Promise.all([r1.text(), r2.text()]);
  assert.equal(t1, t2);
  const manifest = JSON.parse(t1) as Awaited<ReturnType<typeof buildUiBundleManifest>>;
  assert.ok(manifest);
  assert.equal(manifest.commitSha, 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2');
  assert.equal(manifest.builtAt, '2026-12-01T08:00:00.000Z');
  assert.deepEqual(
    manifest.files.map((file) => file.path),
    ['assets/app.js', 'build-info.json', 'index.html'],
  );
  assert.equal(manifest.hash, computeUiBundleHash(manifest.files));
  const indexEntry = manifest.files.find((file) => file.path === 'index.html');
  assert.equal(indexEntry?.sha256, createHash('sha256').update(indexHtml).digest('hex'));
  assert.equal(indexEntry?.size, Buffer.byteLength(indexHtml));

  // Regular asset file resolves with exact contents.
  const jsRes = await fetch(`${server.origin}${UI_BUNDLE_FILES_PREFIX}assets/app.js`);
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get('content-type') ?? '', /javascript/);
  assert.equal(await jsRes.text(), appJs);

  // Missing file returns 404 (no SPA index.html fallback).
  const missingRes = await fetch(`${server.origin}${UI_BUNDLE_FILES_PREFIX}assets/missing.js`);
  assert.equal(missingRes.status, 404);

  // Symlink is refused with 403.
  const symlinkRes = await fetch(`${server.origin}${UI_BUNDLE_FILES_PREFIX}escape.txt`);
  assert.equal(symlinkRes.status, 403);

  // Path traversal and malformed encodings are refused with 400 (raw http.request avoids client URL normalization).
  const rawStatus = (path: string) =>
    new Promise<number>((resolveStatus, reject) => {
      const req = httpRequest(server.origin, { path, method: 'GET' }, (res) => {
        res.resume();
        res.on('end', () => resolveStatus(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end();
    });
  for (const badPath of ['../outside.txt', '%2e%2e/outside.txt', 'a\\b.js', '%00', '%GG']) {
    assert.equal(await rawStatus(`${UI_BUNDLE_FILES_PREFIX}${badPath}`), 400, badPath);
  }

  // Non-GET/HEAD methods are rejected with 405.
  const postRes = await fetch(`${server.origin}${UI_BUNDLE_MANIFEST_PATH}`, { method: 'POST' });
  assert.equal(postRes.status, 405);

  // Unrelated routes are not claimed by isUiBundleRoute.
  const otherRes = await fetch(`${server.origin}/other`);
  assert.equal(otherRes.status, 404);
  assert.equal(await otherRes.text(), 'fallthrough');
});

test('UI bundle manifest returns 404 when absent and retryable 503 on filesystem races without crashing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'farmslot-ui-bundle-race-'));
  const uiDist = join(dir, 'dist');
  const server = await startTestServer((req, res) => {
    void serveUiBundleRoute(req, res, { uiDistDir: uiDist, repoRoot: dir });
  });
  t.after(async () => {
    await chmod(join(uiDist, 'assets'), 0o755).catch(() => {});
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Missing bundle returns 404 gracefully.
  assert.equal((await fetch(`${server.origin}${UI_BUNDLE_MANIFEST_PATH}`)).status, 404);
  assert.equal((await fetch(`${server.origin}${UI_BUNDLE_FILES_PREFIX}index.html`)).status, 404);

  // Simulate unreadable subdirectory during build/replace (EACCES/EPERM -> non-crashing 503 or 500, never crash).
  await mkdir(join(uiDist, 'assets'), { recursive: true });
  await writeFile(join(uiDist, 'index.html'), '<h1>ok</h1>');
  await writeFile(join(uiDist, 'assets', 'chunk.js'), 'export default 1;');
  await chmod(join(uiDist, 'assets'), 0o000);
  const res = await fetch(`${server.origin}${UI_BUNDLE_MANIFEST_PATH}`);
  assert.ok([500, 503].includes(res.status), `expected 500 or 503, got ${res.status}`);

  // Recover cleanly once directory is readable again, and refresh manifest when bundle signature changes.
  await chmod(join(uiDist, 'assets'), 0o755);
  const recovered = await fetch(`${server.origin}${UI_BUNDLE_MANIFEST_PATH}`);
  assert.equal(recovered.status, 200);
  const firstManifest = (await recovered.json()) as { hash: string };

  await writeFile(join(uiDist, 'index.html'), '<h1>updated-v2</h1>');
  const updated = await fetch(`${server.origin}${UI_BUNDLE_MANIFEST_PATH}`);
  assert.equal(updated.status, 200);
  const secondManifest = (await updated.json()) as { hash: string };
  assert.notEqual(secondManifest.hash, firstManifest.hash);
});

test('serveStaticUi sends baseline CSP and hardening headers on index.html and assets', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'farmslot-static-ui-csp-'));
  const uiDist = join(dir, 'dist');
  const assets = join(uiDist, 'assets');
  await mkdir(assets, { recursive: true });
  await writeFile(join(uiDist, 'index.html'), '<!doctype html><title>Command Center</title>');
  await writeFile(join(assets, 'app.js'), 'console.log("ok");');

  const server = await startTestServer((req, res) => {
    if (!serveStaticUi(req, res, { uiDistDir: uiDist })) {
      res.writeHead(404);
      res.end('not found');
    }
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const docRes = await fetch(`${server.origin}/`);
  assert.equal(docRes.status, 200);
  assert.equal(docRes.headers.get('content-security-policy'), STATIC_UI_CSP);
  assert.match(STATIC_UI_CSP, /object-src 'none'/);
  assert.match(STATIC_UI_CSP, /base-uri 'none'/);
  assert.match(STATIC_UI_CSP, /form-action 'self'/);
  assert.match(STATIC_UI_CSP, /frame-ancestors 'none'/);
  assert.doesNotMatch(
    STATIC_UI_CSP,
    /\bscript-src\b/,
    'document CSP must not block client-generated srcdoc visual card nonce scripts',
  );
  assert.equal(docRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(docRes.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(docRes.headers.get('cache-control'), 'no-cache');

  const assetRes = await fetch(`${server.origin}/assets/app.js`);
  assert.equal(assetRes.status, 200);
  assert.equal(assetRes.headers.get('content-security-policy'), null);
  assert.equal(assetRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(assetRes.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(assetRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
});
