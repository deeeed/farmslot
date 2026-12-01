import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { startUiServer } from '../src/server.mjs';
import {
  computeManifestHash,
  gatewayHttpOrigin,
  resolveCachedUiRoot,
  syncUiBundle,
  UI_BUNDLE_FILES_PREFIX,
  UI_BUNDLE_MANIFEST_PATH,
  validateUiManifest,
} from '../src/ui-sync.mjs';

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function makeManifest(
  fileMap,
  { commitSha = 'a'.repeat(40), builtAt = '2026-12-01T12:00:00.000Z' } = {},
) {
  const files = Object.entries(fileMap)
    .map(([path, content]) => ({
      path,
      sha256: sha256(content),
      size: Buffer.byteLength(content),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    hash: computeManifestHash(files),
    commitSha,
    builtAt,
    files,
  };
}

async function startMockGateway(handler) {
  const server = createServer(handler);
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  return {
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolveClose, reject) => {
        server.close((error) => (error ? reject(error) : resolveClose()));
        server.closeAllConnections();
      }),
  };
}

test('gatewayHttpOrigin enforces trusted origins and TLS for remote gateways', () => {
  assert.equal(gatewayHttpOrigin({ url: 'ws://127.0.0.1:7777/ws' }), 'http://127.0.0.1:7777');
  assert.equal(gatewayHttpOrigin({ url: 'ws://localhost:7777/ws' }), 'http://localhost:7777');
  assert.equal(
    gatewayHttpOrigin({ url: 'wss://farm.example:8443/ws' }),
    'https://farm.example:8443',
  );
  assert.throws(() => gatewayHttpOrigin({ url: 'ws://remote.example:7777/ws' }), /plaintext HTTP/);
  assert.throws(() => gatewayHttpOrigin({ url: 'https://farm.example/ws' }), /ws:\/\/ or wss:\/\//);
  assert.throws(() => gatewayHttpOrigin({ url: 'wss://user:pass@farm.example/ws' }));
});

test('validateUiManifest rejects path traversal, hash mismatch, missing index.html, and oversized bundles', () => {
  const valid = makeManifest({ 'index.html': '<h1>ok</h1>', 'assets/app.js': 'export default 1;' });
  assert.equal(validateUiManifest(valid).hash, valid.hash);

  for (const badPath of [
    '../escape.js',
    'assets/../../etc/passwd',
    '/abs.js',
    'a\\b.js',
    'a\0b.js',
    './index.html',
  ]) {
    const bad = makeManifest({ 'index.html': '<h1>ok</h1>', [badPath]: 'x' });
    assert.throws(() => validateUiManifest(bad), /Path traversal|Unsafe bundle|Invalid/, badPath);
  }

  assert.throws(
    () => validateUiManifest(makeManifest({ 'assets/app.js': 'x' })),
    /missing index\.html/,
  );
  assert.throws(() => validateUiManifest({ ...valid, hash: '0'.repeat(64) }), /does not match/);
  assert.throws(() => validateUiManifest(valid, { maxFileBytes: 4 }), /oversized/);
  assert.throws(() => validateUiManifest(valid, { maxBundleBytes: 10 }), /maximum total size/);
  assert.throws(() => validateUiManifest(valid, { maxFiles: 1 }), /maximum file count/);
});

test('syncUiBundle verifies SHA-256, promotes atomically, preserves pinned active bundle across deferred updates, and serves via server.mjs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'farmslot-ui-sync-'));
  const userDataDir = join(dir, 'userData');
  const bakedUiDir = join(dir, 'baked-ui');
  const settingsDir = join(dir, 'settings');
  await mkdir(join(bakedUiDir, 'assets'), { recursive: true });
  await mkdir(settingsDir, { recursive: true });
  await writeFile(join(bakedUiDir, 'index.html'), '<h1>Baked v1</h1>');
  await writeFile(join(bakedUiDir, 'assets', 'baked.js'), 'console.log("baked");');
  await writeFile(join(settingsDir, 'index.html'), '<h1>Settings</h1>');

  let currentFiles = {
    'index.html': '<!doctype html><script src="/assets/v2.js"></script><h1>Synced v2</h1>',
    'assets/v2.js': 'export const version = 2;',
  };
  let currentManifest = makeManifest(currentFiles, {
    commitSha: '1111111111111111111111111111111111111111',
    builtAt: '2026-12-01T12:00:00.000Z',
  });

  const gateway = await startMockGateway((req, res) => {
    if (req.url === UI_BUNDLE_MANIFEST_PATH) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(currentManifest));
      return;
    }
    if (req.url?.startsWith(UI_BUNDLE_FILES_PREFIX)) {
      const rel = decodeURIComponent(req.url.slice(UI_BUNDLE_FILES_PREFIX.length));
      if (Object.hasOwn(currentFiles, rel)) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(currentFiles[rel]);
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });

  const uiServer = await startUiServer(bakedUiDir, settingsDir, userDataDir);
  t.after(async () => {
    await uiServer.close();
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  });

  const bakedBuildInfo = {
    version: '0.2.0',
    commitSha: '0000000000000000000000000000000000000000',
    builtAt: '2026-12-01T10:00:00.000Z',
    dirty: false,
  };

  // Pending (unverified) connection is skipped
  const pendingResult = await syncUiBundle({
    connection: { url: gateway.wsUrl, pending: true },
    userDataDir,
    bakedBuildInfo,
  });
  assert.equal(pendingResult.status, 'skipped-unverified');

  // Initial sync pulls v2
  const first = await syncUiBundle({
    connection: { url: gateway.wsUrl },
    userDataDir,
    bakedBuildInfo,
  });
  assert.equal(first.status, 'updated');
  assert.equal(first.hash, currentManifest.hash);

  // Switch active UI root dynamically while preserving exact 127.0.0.1:<port>/cc/ origin
  const originalOrigin = uiServer.origin;
  await uiServer.setUiRoot(first.uiRoot);
  assert.equal(uiServer.origin, originalOrigin);

  const ccRes = await fetch(`${uiServer.origin}/cc/`);
  assert.equal(ccRes.status, 200);
  assert.match(await ccRes.text(), /Synced v2/);

  // Assets built with base '/' resolve cleanly at /assets/* as well as /cc/assets/*
  const rootAssetRes = await fetch(`${uiServer.origin}/assets/v2.js`);
  assert.equal(rootAssetRes.status, 200);
  assert.equal(await rootAssetRes.text(), 'export const version = 2;');
  const ccAssetRes = await fetch(`${uiServer.origin}/cc/assets/v2.js`);
  assert.equal(ccAssetRes.status, 200);
  assert.equal(await ccAssetRes.text(), 'export const version = 2;');

  // Re-syncing same hash is a fast no-op when all files are intact
  const noop = await syncUiBundle({
    connection: { url: gateway.wsUrl },
    userDataDir,
    bakedBuildInfo,
    currentActiveHash: first.hash,
    pinnedHash: first.hash,
    currentActiveDir: first.uiRoot,
  });
  assert.equal(noop.status, 'up-to-date');

  // Deleting an asset inside cached v2 causes syncUiBundle to detect corruption and re-download instead of reusing
  await rm(join(first.uiRoot, 'assets', 'v2.js'));
  const repaired = await syncUiBundle({
    connection: { url: gateway.wsUrl },
    userDataDir,
    bakedBuildInfo,
    currentActiveHash: first.hash,
    pinnedHash: first.hash,
    currentActiveDir: first.uiRoot,
  });
  assert.equal(repaired.status, 'updated');
  assert.equal(
    await readFile(join(first.uiRoot, 'assets', 'v2.js'), 'utf8'),
    'export const version = 2;',
  );

  // Sync deferred updates v3 and v4 while v2 is STILL pinned (served before reload) -> v2 MUST NOT be pruned!
  const v3Files = {
    'index.html': '<h1>Synced v3</h1>',
    'assets/v3.js': 'export const version = 3;',
  };
  currentFiles = v3Files;
  currentManifest = makeManifest(v3Files, {
    commitSha: '2222222222222222222222222222222222222222',
    builtAt: '2026-12-01T13:00:00.000Z',
  });
  const second = await syncUiBundle({
    connection: { url: gateway.wsUrl },
    userDataDir,
    bakedBuildInfo,
    currentActiveHash: first.hash,
    pinnedHash: first.hash,
    currentActiveDir: first.uiRoot,
  });
  assert.equal(second.status, 'updated');

  const v4Files = {
    'index.html': '<h1>Synced v4</h1>',
    'assets/v4.js': 'export const version = 4;',
  };
  currentFiles = v4Files;
  currentManifest = makeManifest(v4Files, {
    commitSha: '3333333333333333333333333333333333333333',
    builtAt: '2026-12-01T14:00:00.000Z',
  });
  const third = await syncUiBundle({
    connection: { url: gateway.wsUrl },
    userDataDir,
    bakedBuildInfo,
    currentActiveHash: second.hash,
    pinnedHash: first.hash,
    currentActiveDir: first.uiRoot,
  });
  assert.equal(third.status, 'updated');

  const cacheEntries = (await readdir(join(userDataDir, 'ui-cache'))).filter((name) =>
    /^[0-9a-f]{64}$/.test(name),
  );
  assert.equal(cacheEntries.length, 2);
  assert.ok(
    cacheEntries.includes(first.hash),
    'pinned active bundle must be retained until reload',
  );
  assert.ok(cacheEntries.includes(third.hash), 'latest synced bundle must be retained');

  // If the active cached directory is deleted at runtime, server.mjs automatically falls back to baked ui-dist/
  await uiServer.setUiRoot(third.uiRoot);
  await rm(third.uiRoot, { recursive: true, force: true });
  const fallbackRes = await fetch(`${uiServer.origin}/cc/`);
  assert.equal(fallbackRes.status, 200);
  assert.match(await fallbackRes.text(), /Baked v1/);
});

test('syncUiBundle rejects SHA-256 mismatch, redirects, stalled bodies, oversized manifests, and unwritable cache dirs without throwing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'farmslot-ui-tamper-'));
  const userDataDir = join(dir, 'userData');
  const files = {
    'index.html': '<h1>legit</h1>',
    'assets/a.js': 'console.log("ok");',
    'assets/b.js': 'console.log("b2");',
  };
  const manifest = makeManifest(files);

  let mode = 'tamper';
  const gateway = await startMockGateway((req, res) => {
    if (req.url === UI_BUNDLE_MANIFEST_PATH) {
      if (mode === 'stall-manifest') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"partial":');
        return; // intentionally keep open to test body-read timeout
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(manifest));
      return;
    }
    if (mode === 'redirect') {
      res.writeHead(302, { Location: 'https://evil.example/payload.js' });
      res.end();
      return;
    }
    if (mode === 'worker-race') {
      if (req.url === `${UI_BUNDLE_FILES_PREFIX}assets/a.js`) {
        res.writeHead(500);
        res.end('boom');
        return;
      }
      // Slow sibling worker must be aborted and settled before staging dir cleanup
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end('<h1>legit</h1>');
        }
      }, 250).unref();
      return;
    }
    if (req.url === `${UI_BUNDLE_FILES_PREFIX}index.html`) {
      res.writeHead(200);
      res.end('<h1>legit</h1>');
      return;
    }
    res.writeHead(200);
    res.end('console.log("NO");');
  });
  t.after(async () => {
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  });

  const tampered = await syncUiBundle({ connection: { url: gateway.wsUrl }, userDataDir });
  assert.equal(tampered.status, 'error');
  assert.match(tampered.error, /SHA-256 mismatch/);

  mode = 'redirect';
  const redirected = await syncUiBundle({ connection: { url: gateway.wsUrl }, userDataDir });
  assert.equal(redirected.status, 'error');
  assert.match(redirected.error, /Refused redirect/);

  mode = 'stall-manifest';
  const stalled = await syncUiBundle({
    connection: { url: gateway.wsUrl },
    userDataDir,
    timeoutMs: 120,
  });
  assert.equal(stalled.status, 'offline');

  // Oversized manifest rejected
  mode = 'tamper';
  const oversizedManifest = await syncUiBundle({
    connection: { url: gateway.wsUrl },
    userDataDir,
    maxManifestBytes: 32,
  });
  assert.equal(oversizedManifest.status, 'offline');
  assert.match(oversizedManifest.error, /exceeded size limit/);

  // Worker cancellation leaves zero stray staging dirs
  mode = 'worker-race';
  const workerFailure = await syncUiBundle({
    connection: { url: gateway.wsUrl },
    userDataDir,
    timeoutMs: 1000,
  });
  assert.equal(workerFailure.status, 'error');
  const cacheEntries = await readdir(join(userDataDir, 'ui-cache'));
  assert.deepEqual(cacheEntries, []);

  // Unwritable/blocked cache dir returns { status: 'error' } instead of rejecting
  const blockedUserData = join(dir, 'file-not-dir');
  await writeFile(blockedUserData, 'not-a-directory');
  mode = 'tamper';
  const writeFailure = await syncUiBundle({
    connection: { url: gateway.wsUrl },
    userDataDir: blockedUserData,
  });
  assert.equal(writeFailure.status, 'error');
});

test('syncUiBundle degrades gracefully on 404 (older gateway) and offline errors', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'farmslot-ui-404-'));
  const userDataDir = join(dir, 'userData');
  const gateway = await startMockGateway((_req, res) => {
    res.writeHead(404);
    res.end('Not found');
  });
  t.after(async () => {
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  });

  const unsupported = await syncUiBundle({ connection: { url: gateway.wsUrl }, userDataDir });
  assert.equal(unsupported.status, 'unsupported');

  const offline = await syncUiBundle({
    connection: { url: 'ws://127.0.0.1:1/ws' },
    userDataDir,
    fetchImpl: async () => {
      throw new Error('connect ECONNREFUSED');
    },
  });
  assert.equal(offline.status, 'offline');
});

test('resolveCachedUiRoot binds cache to verified gateway origin and falls back when mismatched, pending, newer baked, or symlinked', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'farmslot-ui-resolve-'));
  const userDataDir = join(dir, 'userData');
  const bakedUiDir = join(dir, 'baked');
  const cacheDir = join(userDataDir, 'ui-cache');
  const hash = 'a'.repeat(64);
  const versionDir = join(cacheDir, hash);
  await mkdir(bakedUiDir, { recursive: true });
  await mkdir(versionDir, { recursive: true });
  await writeFile(join(bakedUiDir, 'index.html'), '<h1>baked</h1>');
  await writeFile(join(versionDir, 'index.html'), '<h1>cached</h1>');
  await writeFile(
    join(cacheDir, 'active.json'),
    JSON.stringify({
      hash,
      commitSha: 'b'.repeat(40),
      builtAt: '2026-12-01T12:00:00.000Z',
      syncedAt: '2026-12-01T12:05:00.000Z',
      gatewayOrigin: 'https://gateway-a.example',
    }),
  );
  t.after(() => rm(dir, { recursive: true, force: true }));

  const gatewayA = { url: 'wss://gateway-a.example/ws' };
  const gatewayB = { url: 'wss://gateway-b.example/ws' };

  // Missing or pending connection -> must NOT serve cached bundle
  assert.equal(
    (await resolveCachedUiRoot({ userDataDir, bakedUiDir, bakedBuildInfo: null, connection: null }))
      .reason,
    'no-verified-connection',
  );
  assert.equal(
    (
      await resolveCachedUiRoot({
        userDataDir,
        bakedUiDir,
        bakedBuildInfo: null,
        connection: { ...gatewayA, pending: true },
      })
    ).reason,
    'no-verified-connection',
  );

  // Different gateway origin -> must NOT serve gateway-a's cached bundle
  const mismatch = await resolveCachedUiRoot({
    userDataDir,
    bakedUiDir,
    bakedBuildInfo: { builtAt: '2026-12-01T10:00:00.000Z' },
    connection: gatewayB,
  });
  assert.equal(mismatch.source, 'baked');
  assert.equal(mismatch.reason, 'gateway-mismatch');

  // Matching verified gateway and cache newer than baked -> uses cache
  const useCached = await resolveCachedUiRoot({
    userDataDir,
    bakedUiDir,
    bakedBuildInfo: { builtAt: '2026-12-01T10:00:00.000Z' },
    connection: gatewayA,
  });
  assert.equal(useCached.source, 'synced');
  assert.equal(useCached.active?.hash, hash);

  // Fresh .app install (baked newer than cache) -> falls back to baked
  const bakedNewer = await resolveCachedUiRoot({
    userDataDir,
    bakedUiDir,
    bakedBuildInfo: { builtAt: '2026-12-01T15:00:00.000Z' },
    connection: gatewayA,
  });
  assert.equal(bakedNewer.source, 'baked');
  assert.equal(bakedNewer.reason, 'baked-newer');

  // Symlinked index.html in cache -> rejected and falls back to baked
  await rm(join(versionDir, 'index.html'));
  await symlink(join(bakedUiDir, 'index.html'), join(versionDir, 'index.html'));
  const symlinked = await resolveCachedUiRoot({
    userDataDir,
    bakedUiDir,
    bakedBuildInfo: { builtAt: '2026-12-01T10:00:00.000Z' },
    connection: gatewayA,
  });
  assert.equal(symlinked.source, 'baked');
  assert.equal(symlinked.reason, 'missing-cache');

  // Corrupt active.json -> falls back to baked
  await writeFile(join(cacheDir, 'active.json'), '{not-json');
  const corrupt = await resolveCachedUiRoot({
    userDataDir,
    bakedUiDir,
    bakedBuildInfo: null,
    connection: gatewayA,
  });
  assert.equal(corrupt.source, 'baked');
  assert.equal(await readFile(join(corrupt.uiRoot, 'index.html'), 'utf8'), '<h1>baked</h1>');
});

test('setUiRoot generation guard and superseded sync abort prevent stale gateway takeover or cache pruning', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'farmslot-ui-race-'));
  const userDataDir = join(dir, 'userData');
  const bakedUiDir = join(dir, 'baked');
  const oldBundleDir = join(dir, 'old-bundle');
  const settingsDir = join(dir, 'settings');
  await mkdir(bakedUiDir, { recursive: true });
  await mkdir(oldBundleDir, { recursive: true });
  await mkdir(settingsDir, { recursive: true });
  await writeFile(join(bakedUiDir, 'index.html'), '<h1>Baked</h1>');
  await writeFile(join(oldBundleDir, 'index.html'), '<h1>Old Gateway</h1>');
  await writeFile(join(settingsDir, 'index.html'), '<h1>Settings</h1>');

  const uiServer = await startUiServer(bakedUiDir, settingsDir, userDataDir);
  t.after(async () => {
    await uiServer.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Start an async setUiRoot(oldBundleDir) and immediately race it against reset setUiRoot(null)
  let currentGen = 1;
  const staleSwitch = uiServer.setUiRoot(oldBundleDir, { isCurrent: () => currentGen === 1 });
  currentGen = 2;
  assert.equal(await uiServer.setUiRoot(null), true);
  assert.equal(await staleSwitch, false);
  assert.equal(uiServer.getUiRoot(), uiServer.bakedUiRoot);
  const ccBody = await (await fetch(`${uiServer.origin}/cc/`)).text();
  assert.match(ccBody, /Baked/);

  // Read fallback on a deleted active bundle must not bump uiRootEpoch or cancel a concurrent setUiRoot
  const vanishedDir = join(dir, 'vanished-bundle');
  const freshDir = join(dir, 'fresh-bundle');
  await mkdir(vanishedDir, { recursive: true });
  await mkdir(freshDir, { recursive: true });
  await writeFile(join(vanishedDir, 'index.html'), '<h1>Vanished</h1>');
  await writeFile(join(freshDir, 'index.html'), '<h1>Fresh</h1>');
  assert.equal(await uiServer.setUiRoot(vanishedDir), true);
  await rm(vanishedDir, { recursive: true, force: true });
  const [fallbackRes, promoted] = await Promise.all([
    fetch(`${uiServer.origin}/cc/`),
    uiServer.setUiRoot(freshDir),
  ]);
  assert.equal(fallbackRes.status, 200);
  assert.equal(promoted, true);
  assert.match(await (await fetch(`${uiServer.origin}/cc/`)).text(), /Fresh/);

  // Fresh sibling .staging-* directory owned by a concurrent sync must survive pruneOldCacheVersions
  const cacheDir = join(userDataDir, 'ui-cache');
  const liveSiblingStaging = join(cacheDir, '.staging-live-sibling');
  await mkdir(liveSiblingStaging, { recursive: true });
  await writeFile(join(liveSiblingStaging, 'partial.tmp'), 'in-flight');

  const newerHash = 'c'.repeat(64);
  const newerDir = join(cacheDir, newerHash);
  await mkdir(newerDir, { recursive: true });
  await writeFile(join(newerDir, 'index.html'), '<h1>Gateway B</h1>');
  const newerActive = {
    hash: newerHash,
    commitSha: 'd'.repeat(40),
    builtAt: '2026-12-01T15:00:00.000Z',
    syncedAt: '2026-12-01T15:00:01.000Z',
    gatewayOrigin: 'https://gateway-b.example',
  };
  await writeFile(join(cacheDir, 'active.json'), JSON.stringify(newerActive));

  const oldFiles = { 'index.html': '<h1>Gateway A</h1>', 'assets/a.js': 'export const a = 1;' };
  const oldManifest = makeManifest(oldFiles);
  let allowCommit = true;
  const oldGateway = await startMockGateway((req, res) => {
    if (req.url === UI_BUNDLE_MANIFEST_PATH) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(oldManifest));
      return;
    }
    if (req.url === `${UI_BUNDLE_FILES_PREFIX}assets/a.js`) {
      // Simulate gateway switch happening right before commit
      allowCommit = false;
      res.writeHead(200);
      res.end(oldFiles['assets/a.js']);
      return;
    }
    res.writeHead(200);
    res.end(oldFiles['index.html']);
  });
  t.after(() => oldGateway.close());

  const superseded = await syncUiBundle({
    connection: { url: oldGateway.wsUrl },
    userDataDir,
    shouldCommit: () => allowCommit,
  });
  assert.equal(superseded.status, 'aborted');

  // Gateway B's active.json and cached directory remain completely intact
  const activeAfter = JSON.parse(await readFile(join(cacheDir, 'active.json'), 'utf8'));
  assert.equal(activeAfter.hash, newerHash);
  assert.equal(activeAfter.gatewayOrigin, 'https://gateway-b.example');
  assert.equal(await readFile(join(newerDir, 'index.html'), 'utf8'), '<h1>Gateway B</h1>');

  // Now allow a real sync and verify liveSiblingStaging is NOT deleted by pruning
  allowCommit = true;
  const committed = await syncUiBundle({
    connection: { url: oldGateway.wsUrl },
    userDataDir,
    shouldCommit: () => true,
  });
  assert.equal(committed.status, 'updated');
  assert.equal(await readFile(join(liveSiblingStaging, 'partial.tmp'), 'utf8'), 'in-flight');

  // Verify pending sign-in in main.mjs resets without reloading the renderer mid-exchange
  const mainSource = await readFile(new URL('../src/main.mjs', import.meta.url), 'utf8');
  assert.match(
    mainSource,
    /if\s*\(\s*candidate\.pending\s*\)\s*\{[\s\S]*?resetUiToBaked\(\{\s*reload:\s*false\s*\}\)/u,
  );
});
