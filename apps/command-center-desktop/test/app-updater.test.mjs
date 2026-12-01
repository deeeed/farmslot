import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  checkForAppUpdate,
  compareSemver,
  createAppUpdater,
  isNewerVersion,
  parseSemver,
  validateFeedUrl,
  validateReleaseUrl,
} from '../src/app-updater.mjs';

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
    validateFeedUrl('https://api.github.com/repos/deeeed/farmslot/releases/latest'),
    'https://api.github.com/repos/deeeed/farmslot/releases/latest',
  );
  assert.throws(() =>
    validateFeedUrl('http://api.github.com/repos/deeeed/farmslot/releases/latest'),
  );
  assert.equal(
    validateFeedUrl('http://127.0.0.1:9999/releases/latest', { allowLoopbackHttp: true }),
    'http://127.0.0.1:9999/releases/latest',
  );
});

test('checkForAppUpdate detects newer releases, ignores drafts/prereleases, and handles offline/untrusted responses safely', async () => {
  const jsonResponse = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });

  const newer = await checkForAppUpdate({
    currentVersion: '0.2.0',
    fetchImpl: async () =>
      jsonResponse(200, {
        tag_name: 'v0.3.0',
        name: 'Farmslot v0.3.0',
        html_url: 'https://github.com/deeeed/farmslot/releases/tag/v0.3.0',
        published_at: '2026-12-01T00:00:00Z',
        draft: false,
        prerelease: false,
      }),
  });
  assert.equal(newer.status, 'update-available');
  assert.equal(newer.latestVersion, '0.3.0');
  assert.equal(newer.releaseUrl, 'https://github.com/deeeed/farmslot/releases/tag/v0.3.0');

  const same = await checkForAppUpdate({
    currentVersion: '0.3.0',
    fetchImpl: async () =>
      jsonResponse(200, {
        tag_name: 'v0.3.0',
        html_url: 'https://github.com/deeeed/farmslot/releases/tag/v0.3.0',
      }),
  });
  assert.equal(same.status, 'up-to-date');

  const prerelease = await checkForAppUpdate({
    currentVersion: '0.2.0',
    fetchImpl: async () =>
      jsonResponse(200, {
        tag_name: 'v0.4.0-rc.1',
        prerelease: true,
        html_url: 'https://github.com/deeeed/farmslot/releases/tag/v0.4.0-rc.1',
      }),
  });
  assert.equal(prerelease.status, 'up-to-date');

  const untrustedUrl = await checkForAppUpdate({
    currentVersion: '0.2.0',
    fetchImpl: async () =>
      jsonResponse(200, {
        tag_name: 'v0.9.0',
        html_url: 'https://attacker.example/malware.dmg',
      }),
  });
  assert.equal(untrustedUrl.status, 'error');
  assert.match(untrustedUrl.error, /not trusted/);

  const offline = await checkForAppUpdate({
    currentVersion: '0.2.0',
    fetchImpl: async () => {
      throw new Error('network unreachable');
    },
  });
  assert.equal(offline.status, 'error');
  assert.match(offline.error, /network unreachable/);

  const notFound = await checkForAppUpdate({
    currentVersion: '0.2.0',
    fetchImpl: async () => jsonResponse(404, { message: 'Not Found' }),
  });
  assert.equal(notFound.status, 'up-to-date');

  const disabled = await checkForAppUpdate({
    currentVersion: '0.2.0',
    disabled: true,
    fetchImpl: async () => {
      throw new Error('should not fetch when disabled');
    },
  });
  assert.equal(disabled.status, 'disabled');
});

test('createAppUpdater notifies listeners and tracks latest state', async () => {
  const states = [];
  const updater = createAppUpdater({
    currentVersion: '0.2.0',
    disabled: false,
    onStateChange: (next) => states.push(next),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v0.2.5',
        html_url: 'https://github.com/deeeed/farmslot/releases/tag/v0.2.5',
      }),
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
