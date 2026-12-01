import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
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
  serveUiBundleRoute,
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

test('UI bundle manifest hashes regular files, skips symlinks, and serves verified files only', async (t) => {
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
    if (!serveUiBundleRoute(req, res, { uiDistDir: uiDist, repoRoot: dir })) {
      res.writeHead(404);
      res.end('fallthrough');
    }
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const manifestRes = await fetch(`${server.origin}${UI_BUNDLE_MANIFEST_PATH}`);
  assert.equal(manifestRes.status, 200);
  const manifest = (await manifestRes.json()) as ReturnType<typeof buildUiBundleManifest>;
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

  // Path traversal and malformed encodings are refused with 400 (use raw http.request to prevent client URL normalization).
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

  // Unrelated routes are not claimed by serveUiBundleRoute.
  const otherRes = await fetch(`${server.origin}/other`);
  assert.equal(otherRes.status, 404);
  assert.equal(await otherRes.text(), 'fallthrough');
});

test('UI bundle manifest returns 404 gracefully when no built UI exists', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'farmslot-ui-bundle-empty-'));
  const server = await startTestServer((req, res) => {
    if (!serveUiBundleRoute(req, res, { uiDistDir: join(dir, 'missing'), repoRoot: dir })) {
      res.writeHead(500);
      res.end();
    }
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const manifestRes = await fetch(`${server.origin}${UI_BUNDLE_MANIFEST_PATH}`);
  assert.equal(manifestRes.status, 404);
  const fileRes = await fetch(`${server.origin}${UI_BUNDLE_FILES_PREFIX}index.html`);
  assert.equal(fileRes.status, 404);
});
