import assert from 'node:assert/strict';
import test from 'node:test';

import {
  deepLinkAction,
  EMPTY_TOOL_FORM,
  installBuildAction,
  locationAction,
  permissionAction,
} from './device-tools-model.js';

const form = (overrides: Partial<typeof EMPTY_TOOL_FORM>) => ({ ...EMPTY_TOOL_FORM, ...overrides });

test('a shared device installs only a build with its SHA-256', () => {
  const buildPath = ' /builds/app.apk ';
  assert.ok('problem' in installBuildAction(form({ buildPath }), true));
  assert.deepEqual(installBuildAction(form({ buildPath }), false), {
    action: { tool: 'install-build', path: '/builds/app.apk' },
  });
  assert.deepEqual(installBuildAction(form({ buildPath, buildSha256: 'AB'.repeat(32) }), true), {
    action: { tool: 'install-build', path: '/builds/app.apk', sha256: 'ab'.repeat(32) },
  });
  assert.ok('problem' in installBuildAction(form({ buildPath, buildSha256: 'abc' }), false));
  assert.ok('problem' in installBuildAction(form({ buildPath: 'app.apk' }), false));
});

test('links, app ids and coordinates are checked before anything is sent', () => {
  assert.deepEqual(deepLinkAction(form({ deepLink: ' myapp://home ' })), {
    action: { tool: 'deep-link', url: 'myapp://home' },
  });
  assert.ok('problem' in deepLinkAction(form({ deepLink: 'home' })));
  assert.deepEqual(permissionAction(form({ permissionApp: 'com.example.app' }), 'revoke'), {
    action: {
      tool: 'permissions',
      op: 'revoke',
      service: 'camera',
      appId: 'com.example.app',
    },
  });
  assert.ok('problem' in permissionAction(form({ permissionApp: '--all' }), 'grant'));
  assert.deepEqual(locationAction(form({ latitude: '22.3', longitude: '114.2' })), {
    action: { tool: 'mock-location', lat: 22.3, lon: 114.2 },
  });
  assert.ok('problem' in locationAction(form({ latitude: '', longitude: '1' })));
  assert.ok('problem' in locationAction(form({ latitude: '91', longitude: '1' })));
});
