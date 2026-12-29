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
import { gunzipSync } from 'node:zlib';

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

test('static UI: gzip, 404 for missing assets, immutable only under assets, and HEAD like GET', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'farmslot-static-ui-http-'));
  const uiDist = join(dir, 'dist');
  await mkdir(join(uiDist, 'assets'), { recursive: true });
  const index = `<!doctype html><title>Command Center</title>${'<p>shell</p>'.repeat(200)}`;
  const script = 'console.log("farmslot");\n'.repeat(500);
  const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  await writeFile(join(uiDist, 'index.html'), index);
  await writeFile(join(uiDist, 'sw.js'), '// worker');
  await writeFile(join(uiDist, 'assets', 'index-abc123.js'), script);
  await writeFile(join(uiDist, 'assets', 'logo-abc123.png'), image);

  const server = await startTestServer((req, res) => {
    res.setHeader('Vary', 'Origin'); // As the gateway does before any route.
    if (!serveStaticUi(req, res, { uiDistDir: uiDist })) {
      res.writeHead(404);
      res.end();
    }
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  /** The bytes on the wire: fetch would undo the encoding and hide the length. */
  const send = (method: string, path: string, encoding?: string) =>
    new Promise<{ status?: number; headers: IncomingMessage['headers']; body: Buffer }>(
      (resolveResponse, reject) => {
        const headers = encoding ? { 'Accept-Encoding': encoding } : {};
        httpRequest(`${server.origin}${path}`, { method, headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () =>
            resolveResponse({
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks),
            }),
          );
        })
          .on('error', reject)
          .end();
      },
    );

  const asset = '/assets/index-abc123.js';
  for (const [path, source] of [
    ['/', index],
    [asset, script],
  ]) {
    const zipped = await send('GET', path, 'br, gzip');
    assert.equal(zipped.status, 200);
    assert.equal(zipped.headers['content-encoding'], 'gzip');
    assert.equal(zipped.headers.vary, 'Origin, Accept-Encoding');
    assert.equal(zipped.headers['content-length'], String(zipped.body.byteLength));
    assert.ok(zipped.body.byteLength < source.length / 2);
    assert.equal(gunzipSync(zipped.body).toString(), source);

    for (const refused of [undefined, 'br', 'gzip;q=0, *']) {
      const plain = await send('GET', path, refused);
      assert.equal(plain.headers['content-encoding'], undefined);
      assert.equal(plain.headers.vary, 'Origin, Accept-Encoding');
      assert.equal(plain.headers['content-length'], String(source.length));
      assert.equal(plain.body.toString(), source);
    }
    for (const encoding of [undefined, 'gzip']) {
      const get = await send('GET', path, encoding);
      const head = await send('HEAD', path, encoding);
      assert.equal(head.status, 200);
      assert.equal(head.body.byteLength, 0);
      const { date: _get, ...expected } = get.headers;
      const { date: _head, ...actual } = head.headers;
      assert.deepEqual(actual, expected);
    }
  }

  const png = await send('GET', '/assets/logo-abc123.png', 'gzip');
  assert.equal(png.headers['content-encoding'], undefined);
  assert.equal(png.headers.vary, 'Origin');
  assert.deepEqual(png.body, image);

  const immutable = 'public, max-age=31536000, immutable';
  assert.equal((await send('GET', asset)).headers['cache-control'], immutable);
  assert.equal((await send('GET', '/')).headers['cache-control'], 'no-cache');
  assert.equal((await send('GET', '/sw.js')).headers['cache-control'], 'no-cache');

  for (const path of ['/assets/index-old.js', '/assets/', '/assets', '/assets/..%2f..%2fsecret'])
    for (const method of ['GET', 'HEAD']) {
      const missing = await send(method, path, 'gzip');
      assert.equal(missing.status, 404, `${method} ${path}`);
      assert.equal(missing.headers['cache-control'], 'no-store');
      assert.doesNotMatch(missing.body.toString(), /<!doctype/);
    }
  assert.equal((await send('GET', '/runs/some-route')).body.toString(), index);
  assert.equal((await send('POST', '/')).status, 404);

  // A rebuilt file is compressed again, never answered from the older build.
  await writeFile(join(uiDist, 'index.html'), '<!doctype html><title>Next build</title>');
  assert.match(gunzipSync((await send('GET', '/', 'gzip')).body).toString(), /Next build/);
});

test('static UI: a path that cannot be looked up is a missing file, not a crash', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'farmslot-static-ui-long-'));
  const uiDist = join(dir, 'dist');
  const index = '<!doctype html><title>Command Center</title>';
  await mkdir(join(uiDist, 'assets'), { recursive: true });
  await writeFile(join(uiDist, 'index.html'), index);

  const server = await startTestServer((req, res) => {
    if (!serveStaticUi(req, res, { uiDistDir: uiDist })) {
      res.writeHead(404);
      res.end();
    }
  });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const get = (path: string) =>
    fetch(`${server.origin}${path}`, { signal: AbortSignal.timeout(2000) });

  const segment = 'a'.repeat(300);
  const route = await get(`/${segment}`);
  assert.equal(route.status, 200);
  assert.equal(await route.text(), index);

  const asset = await get(`/assets/${segment}`);
  assert.equal(asset.status, 404);
  assert.equal(await asset.text(), 'Not found');

  // A fault of the host gets the same answer, and is logged.
  const logged = t.mock.method(console, 'error', () => {});
  await chmod(join(uiDist, 'assets'), 0o000);
  assert.equal((await get('/assets/app.js')).status, 404);
  await chmod(join(uiDist, 'assets'), 0o755);
  assert.equal(logged.mock.callCount(), 1);
  assert.match(String(logged.mock.calls[0].arguments[0]), /could not stat .*EACCES/);

  // The same server still answers.
  assert.equal((await get('/')).status, 200);
});
