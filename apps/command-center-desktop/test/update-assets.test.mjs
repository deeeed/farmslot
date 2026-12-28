import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkForAppUpdate } from '../src/app-updater.mjs';
import { updateMenuItems } from '../src/app-updates.mjs';
import {
  checksumFor,
  fetchTrusted,
  resolveUpdateAssets,
  validateUpdateUrl,
} from '../src/update-assets.mjs';

import { serve, serveRelease, sha256 } from './update-fixtures.mjs';

test('only HTTPS on GitHub hosts is trusted, and loopback only when a test enables it', () => {
  for (const host of [
    'api.github.com',
    'github.com',
    'objects.githubusercontent.com',
    'release-assets.githubusercontent.com',
  ]) {
    assert.equal(validateUpdateUrl(`https://${host}/a`), `https://${host}/a`);
    assert.throws(() => validateUpdateUrl(`http://${host}/a`), /https/);
  }
  for (const bad of [
    'https://github.com.evil.example/a',
    'https://raw.githubusercontent.com/a',
    'https://user@github.com/a',
    'https://github.com:8443/a',
    'http://127.0.0.1/a',
    'https://127.0.0.1/a',
    'file:///tmp/a',
  ]) {
    assert.throws(() => validateUpdateUrl(bad), bad);
  }
  const options = { allowLoopbackHttp: true };
  assert.equal(validateUpdateUrl('http://127.0.0.1:1/a', options), 'http://127.0.0.1:1/a');
  assert.throws(() => validateUpdateUrl('http://192.168.1.2/a', options));
});

test('a release check resolves the zip for this architecture and SHA256SUMS', async (t) => {
  const server = await serveRelease(t, { version: '0.3.0', zip: 'zip' });
  const check = (targetArch) =>
    checkForAppUpdate({
      currentVersion: '0.2.0',
      feedUrl: `${server.origin}/releases`,
      allowLoopbackHttp: true,
      targetArch,
    });
  const result = await check('arm64');
  assert.equal(result.status, 'update-available');
  assert.equal(result.assets.zip.name, 'Farmslot-0.3.0-arm64.zip');
  assert.equal(result.assets.zip.url, `${server.origin}${server.zipPath}`);
  assert.match(result.assets.checksums.url, /\/desktop-v0\.3\.0\/SHA256SUMS$/);
  assert.equal((await check('x64')).status, 'up-to-date');

  const options = { version: '0.3.0', arch: 'arm64', allowLoopbackHttp: true };
  const { release } = server;
  const without = (name) => ({ ...release, assets: release.assets.filter((a) => a.name !== name) });
  assert.throws(() => resolveUpdateAssets(without('SHA256SUMS'), options), /SHA256SUMS/);
  assert.throws(() => resolveUpdateAssets(without('Farmslot-0.3.0-arm64.zip'), options), /zip/);
  assert.throws(() => resolveUpdateAssets({ ...release, tag_name: 'v0.3.0' }, options));
  const moved = structuredClone(release);
  moved.assets[0].browser_download_url = `${server.origin}/other/Farmslot-0.3.0-arm64.zip`;
  assert.throws(() => resolveUpdateAssets(moved, options), /outside release/);

  // The release page still offers a release that has no checksums.
  server.routes['/releases'] = JSON.stringify([without('SHA256SUMS')]);
  const manual = await check('arm64');
  assert.equal(manual.status, 'update-available');
  assert.equal(manual.assets, null);
  assert.match(manual.assetsError, /SHA256SUMS/);
});

test('a redirect to an untrusted host is refused before it is requested', async (t) => {
  const other = await serve(t, { '/zip': 'zip' });
  const server = await serve(t, {
    '/evil': (_req, res) =>
      res
        .writeHead(302, { Location: other.origin.replace('http://127.0.0.1', 'http://127.0.0.2') })
        .end(),
    '/https': (_req, res) => res.writeHead(302, { Location: 'https://evil.example/zip' }).end(),
    '/loop': (_req, res) => res.writeHead(302, { Location: '/loop' }).end(),
    '/ok': (_req, res) => res.writeHead(302, { Location: `${other.origin}/zip` }).end(),
  });
  const get = (path) => fetchTrusted(`${server.origin}${path}`, { allowLoopbackHttp: true });
  await assert.rejects(get('/evil'), /https/);
  await assert.rejects(get('/https'), /"evil\.example" is not trusted/);
  await assert.rejects(get('/loop'), /too many times/);
  assert.deepEqual(other.requests, []);
  assert.equal(await (await get('/ok')).text(), 'zip');
});

test('SHA256SUMS must list the file exactly once', () => {
  const digest = sha256('a');
  const text = `${sha256('b')}  Farmslot-1.0.0-arm64.dmg\n${digest}  Farmslot-1.0.0-arm64.zip\n`;
  assert.equal(checksumFor(text, 'Farmslot-1.0.0-arm64.zip'), digest);
  assert.throws(() => checksumFor(text, 'Farmslot-1.0.0-x64.zip'));
  assert.throws(() => checksumFor(text + text, 'Farmslot-1.0.0-arm64.zip'));
  assert.throws(() => checksumFor('abc  a.zip', 'a.zip'));
});

test('the menu offers one-click install, progress, restart and retry', () => {
  const actions = { install() {}, openReleasePage() {}, restart() {} };
  const release = {
    status: 'update-available',
    latestVersion: '0.3.0',
    releaseUrl: 'https://github.com/deeeed/farmslot/releases/tag/desktop-v0.3.0',
  };
  const items = (install) =>
    updateMenuItems({ release, install: { version: '0.3.0', percent: null, ...install } }, actions);
  const [install, page] = items({ phase: 'idle' });
  assert.equal(install.label, 'Download and Install v0.3.0');
  assert.equal(install.click, actions.install);
  assert.equal(page.click, actions.openReleasePage);
  assert.deepEqual(items({ phase: 'downloading', percent: 42 }), [
    { label: 'Downloading v0.3.0… 42%', enabled: false },
  ]);
  assert.equal(items({ phase: 'ready' })[0].click, actions.restart);
  const [retry, fallback] = items({ phase: 'error' });
  assert.equal(retry.label, 'Retry Update to v0.3.0');
  assert.equal(fallback.click, actions.openReleasePage);
  const none = { release: { status: 'up-to-date' }, install: { phase: 'idle' } };
  assert.deepEqual(updateMenuItems(none, actions), []);
});
