import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';

import {
  checkForAppUpdate,
  compareSemver,
  createAppUpdater,
  hasDesktopMacAsset,
  isNewerVersion,
  parseSemver,
  validateReleaseUrl,
} from '../src/app-updater.mjs';
import { validateUpdateUrl } from '../src/update-assets.mjs';

const macAssets = [{ name: 'Farmslot-0.3.0-arm64.dmg' }, { name: 'Farmslot-0.3.0-arm64.zip' }];

test('semver parsing and comparison handle versions, v-prefixes, and prereleases', () => {
  assert.equal(parseSemver('v0.3.1')?.normalized, '0.3.1');
  assert.equal(parseSemver('desktop-v1.2.3-rc.1')?.normalized, '1.2.3-rc.1');
  assert.equal(parseSemver('not-a-version'), null);

  assert.equal(compareSemver('0.2.0', '0.2.0'), 0);
  assert.equal(compareSemver('0.3.0', '0.2.9'), 1);
  assert.equal(compareSemver('0.2.0-rc.1', '0.2.0'), -1);
  assert.equal(compareSemver('0.2.0-rc.2', '0.2.0-rc.1'), 1);

  assert.equal(isNewerVersion('v0.3.0', '0.2.0'), true);
  assert.equal(isNewerVersion('v0.2.0', '0.2.0'), false);
  assert.equal(isNewerVersion('v0.1.9', '0.2.0'), false);
  assert.equal(isNewerVersion('invalid', '0.2.0'), false);

  assert.equal(hasDesktopMacAsset({ assets: macAssets }, 'arm64'), true);
  assert.equal(hasDesktopMacAsset({ assets: macAssets }, 'x64'), false);
  assert.equal(
    hasDesktopMacAsset({ assets: [{ name: 'Farmslot-0.3.0-universal.dmg' }] }, 'x64'),
    true,
  );
  assert.equal(hasDesktopMacAsset({ assets: [{ name: 'Farmslot-0.3.0.dmg' }] }, 'arm64'), true);
  assert.equal(
    hasDesktopMacAsset({ assets: [{ name: 'Farmslot-Dev-0.3.0-arm64.dmg' }] }, 'arm64'),
    false,
  );
  assert.equal(
    hasDesktopMacAsset({ assets: [{ name: 'farmslot-cli-0.99.0.tgz' }] }, 'arm64'),
    false,
  );
  assert.equal(hasDesktopMacAsset({ assets: [] }, 'arm64'), false);
});

test('release and feed URL validators reject untrusted schemes, hosts, paths, and credentials', () => {
  assert.equal(
    validateReleaseUrl('https://github.com/deeeed/farmslot/releases/tag/v0.3.0'),
    'https://github.com/deeeed/farmslot/releases/tag/v0.3.0',
  );
  for (const bad of [
    'http://github.com/deeeed/farmslot/releases/tag/v0.3.0',
    'https://evil.example/deeeed/farmslot/releases/tag/v0.3.0',
    'https://github.com/other/repo/releases/tag/v0.3.0',
    'https://user:pass@github.com/deeeed/farmslot/releases/tag/v0.3.0',
    'javascript:alert(1)',
    'file:///Applications/Farmslot.app',
  ]) {
    assert.throws(() => validateReleaseUrl(bad), bad);
  }

  assert.equal(
    validateUpdateUrl('https://api.github.com/repos/deeeed/farmslot/releases?per_page=10'),
    'https://api.github.com/repos/deeeed/farmslot/releases?per_page=10',
  );
  assert.throws(() =>
    validateUpdateUrl('http://api.github.com/repos/deeeed/farmslot/releases/latest'),
  );
  assert.equal(
    validateUpdateUrl('http://127.0.0.1:9999/releases', { allowLoopbackHttp: true }),
    'http://127.0.0.1:9999/releases',
  );
});

test('checkForAppUpdate advertises only releases shipping a desktop macOS artifact and rejects untrusted/offline responses', async () => {
  const jsonResponse = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  });

  // Release list where newest tag is an unrelated CLI/npm release or wrong arch -> skips them and picks compatible v0.3.0
  const filtered = await checkForAppUpdate({
    currentVersion: '0.2.0',
    targetArch: 'arm64',
    fetchImpl: async () =>
      jsonResponse(200, [
        {
          tag_name: 'v0.99.0',
          name: 'CLI release without desktop bundle',
          html_url: 'https://github.com/deeeed/farmslot/releases/tag/v0.99.0',
          assets: [{ name: 'farmslot-cli-0.99.0.tgz' }],
          draft: false,
          prerelease: false,
        },
        {
          tag_name: 'v0.5.0',
          name: 'Intel-only desktop release',
          html_url: 'https://github.com/deeeed/farmslot/releases/tag/v0.5.0',
          assets: [{ name: 'Farmslot-0.5.0-x64.dmg' }],
          draft: false,
          prerelease: false,
        },
        {
          tag_name: 'v0.4.0-rc.1',
          prerelease: true,
          html_url: 'https://github.com/deeeed/farmslot/releases/tag/v0.4.0-rc.1',
          assets: macAssets,
        },
        {
          tag_name: 'v0.3.0',
          name: 'Farmslot v0.3.0',
          html_url: 'https://github.com/deeeed/farmslot/releases/tag/v0.3.0',
          published_at: '2026-12-01T00:00:00Z',
          assets: macAssets,
          draft: false,
          prerelease: false,
        },
      ]),
  });
  assert.equal(filtered.status, 'update-available');
  assert.equal(filtered.latestVersion, '0.3.0');
  assert.equal(filtered.releaseUrl, 'https://github.com/deeeed/farmslot/releases/tag/v0.3.0');

  // Same check for x64 picks the Intel-only v0.5.0 release
  const x64Match = await checkForAppUpdate({
    currentVersion: '0.2.0',
    targetArch: 'x64',
    fetchImpl: async () =>
      jsonResponse(200, [
        {
          tag_name: 'v0.5.0',
          html_url: 'https://github.com/deeeed/farmslot/releases/tag/v0.5.0',
          assets: [{ name: 'Farmslot-0.5.0-x64.dmg' }],
        },
        {
          tag_name: 'v0.6.0',
          html_url: 'https://github.com/deeeed/farmslot/releases/tag/v0.6.0',
          assets: [{ name: 'Farmslot-0.6.0-arm64.dmg' }],
        },
      ]),
  });
  assert.equal(x64Match.status, 'update-available');
  assert.equal(x64Match.latestVersion, '0.5.0');

  // Repository releases without any desktop asset report up-to-date
  const noDesktopReleases = await checkForAppUpdate({
    currentVersion: '0.2.0',
    targetArch: 'arm64',
    fetchImpl: async () =>
      jsonResponse(200, [
        {
          tag_name: 'v0.99.0',
          html_url: 'https://github.com/deeeed/farmslot/releases/tag/v0.99.0',
          assets: [],
        },
      ]),
  });
  assert.equal(noDesktopReleases.status, 'up-to-date');

  // Same version with desktop asset is up-to-date
  const same = await checkForAppUpdate({
    currentVersion: '0.3.0',
    targetArch: 'arm64',
    fetchImpl: async () =>
      jsonResponse(200, {
        tag_name: 'v0.3.0',
        html_url: 'https://github.com/deeeed/farmslot/releases/tag/v0.3.0',
        assets: macAssets,
      }),
  });
  assert.equal(same.status, 'up-to-date');

  // Untrusted release URL rejected
  const untrustedUrl = await checkForAppUpdate({
    currentVersion: '0.2.0',
    targetArch: 'arm64',
    fetchImpl: async () =>
      jsonResponse(200, {
        tag_name: 'v0.9.0',
        html_url: 'https://attacker.example/malware.dmg',
        assets: macAssets,
      }),
  });
  assert.equal(untrustedUrl.status, 'error');
  assert.match(untrustedUrl.error, /not trusted/);

  // Oversized feed payload rejected
  const oversized = await checkForAppUpdate({
    currentVersion: '0.2.0',
    targetArch: 'arm64',
    maxFeedBytes: 16,
    fetchImpl: async () =>
      jsonResponse(200, {
        tag_name: 'v0.3.0',
        html_url: 'https://github.com/deeeed/farmslot/releases/tag/v0.3.0',
        assets: macAssets,
      }),
  });
  assert.equal(oversized.status, 'error');
  assert.match(oversized.error, /exceeded size limit/);

  // Offline error handled cleanly
  const offline = await checkForAppUpdate({
    currentVersion: '0.2.0',
    targetArch: 'arm64',
    fetchImpl: async () => {
      throw new Error('network unreachable');
    },
  });
  assert.equal(offline.status, 'error');
  assert.match(offline.error, /network unreachable/);

  // 404 is treated as up-to-date
  const notFound = await checkForAppUpdate({
    currentVersion: '0.2.0',
    targetArch: 'arm64',
    fetchImpl: async () => jsonResponse(404, { message: 'Not Found' }),
  });
  assert.equal(notFound.status, 'up-to-date');

  // Disabled skips fetch
  const disabled = await checkForAppUpdate({
    currentVersion: '0.2.0',
    targetArch: 'arm64',
    disabled: true,
    fetchImpl: async () => {
      throw new Error('should not fetch when disabled');
    },
  });
  assert.equal(disabled.status, 'disabled');
});

test('checkForAppUpdate keeps timeout deadline active while reading stalled response bodies', async (t) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('[{"tag_name":'); // stall body indefinitely
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  t.after(
    () =>
      new Promise((resolveClose, reject) => {
        server.close((error) => (error ? reject(error) : resolveClose()));
        server.closeAllConnections();
      }),
  );

  const stalled = await checkForAppUpdate({
    currentVersion: '0.2.0',
    targetArch: 'arm64',
    feedUrl: `http://127.0.0.1:${port}/releases`,
    allowLoopbackHttp: true,
    timeoutMs: 120,
  });
  assert.equal(stalled.status, 'error');
});

test('createAppUpdater notifies listeners and tracks latest state', async () => {
  const states = [];
  const updater = createAppUpdater({
    currentVersion: '0.2.0',
    targetArch: 'arm64',
    disabled: false,
    onStateChange: (next) => states.push(next),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify([
          {
            tag_name: 'v0.2.5',
            html_url: 'https://github.com/deeeed/farmslot/releases/tag/v0.2.5',
            assets: [{ name: 'Farmslot-0.2.5-arm64.dmg' }],
          },
        ]),
    }),
  });
  const result = await updater.checkNow();
  assert.equal(result.status, 'update-available');
  assert.equal(result.latestVersion, '0.2.5');
  assert.equal(states.length, 1);
  assert.equal(
    updater.getState().releaseUrl,
    'https://github.com/deeeed/farmslot/releases/tag/v0.2.5',
  );
  updater.stop();
});
