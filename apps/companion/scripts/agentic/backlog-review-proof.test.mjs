import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertExpectedGatewayUrlField,
  isFreshConnectedSnapshot,
  isRecoverableCdpError,
  sanitizeDiagnosticText,
  sanitizeGatewayOrigin,
  selectLeasedCdpTarget,
} from './backlog-review-proof.mjs';

test('sanitizeGatewayOrigin strips embedded credentials, path, query, and hash', () => {
  assert.equal(
    sanitizeGatewayOrigin('ws://alice:super-secret@127.0.0.1:18791/ws?token=fs_live_abc#frag'),
    'ws://127.0.0.1:18791',
  );
  assert.equal(sanitizeGatewayOrigin('wss://user:pass@[::1]:7801/path'), 'wss://[::1]:7801');
  assert.equal(sanitizeGatewayOrigin('javascript:alert(1)'), '<invalid-url>');
  assert.equal(sanitizeGatewayOrigin('not-a-url'), '<invalid-url>');
  assert.equal(sanitizeGatewayOrigin('   '), null);
  assert.equal(sanitizeGatewayOrigin(null), null);
});

test('assertExpectedGatewayUrlField refuses mismatches without leaking raw credentials', () => {
  assert.doesNotThrow(() =>
    assertExpectedGatewayUrlField('ws://127.0.0.1:18791', 'ws://127.0.0.1:18791'),
  );
  let thrown;
  try {
    assertExpectedGatewayUrlField(
      'ws://admin:top-secret-password@127.0.0.1:18791/extra?token=fs_secret_123',
      'ws://127.0.0.1:18791',
    );
  } catch (error) {
    thrown = error;
  }
  assert(thrown instanceof Error);
  assert(!thrown.message.includes('top-secret-password'));
  assert(!thrown.message.includes('fs_secret_123'));
  assert(!String(thrown.actual ?? '').includes('top-secret-password'));
  assert.match(thrown.message, /ws:\/\/127\.0\.0\.1:18791/);
  assert.match(thrown.message, /extra credentials\/path\/query/);
});

test('sanitizeDiagnosticText redacts credentialed URLs inside error output', () => {
  const sanitized = sanitizeDiagnosticText(
    'Failed connecting to wss://bob:hunter2@gateway.example.com:7801/api?token=abc',
  );
  assert(!sanitized.includes('hunter2'));
  assert(!sanitized.includes('token=abc'));
  assert.match(sanitized, /wss:\/\/gateway\.example\.com:7801/);
});

test('selectLeasedCdpTarget binds to leased simulator and rejects ambiguous devices', () => {
  const targets = [
    {
      id: 'dev-other-1',
      appId: 'net.siteed.farmslot.development',
      deviceName: 'iPhone 15',
      title: 'React Native Experimental (Improved Chrome Reloads)',
      description: 'React Native Bridgeless',
      webSocketDebuggerUrl: 'ws://127.0.0.1:8081/inspector/debug?device=dev-other&page=1',
      reactNative: { logicalDeviceId: 'dev-other' },
    },
    {
      id: 'dev-leased-1',
      appId: 'net.siteed.farmslot.development',
      deviceName: 'iPhone 16 Pro',
      title: 'net.siteed.farmslot.development',
      description: 'native',
      webSocketDebuggerUrl: 'ws://127.0.0.1:8081/inspector/debug?device=dev-leased&page=1',
      reactNative: { logicalDeviceId: 'dev-leased' },
    },
    {
      id: 'dev-leased-2',
      appId: 'net.siteed.farmslot.development',
      deviceName: 'iPhone 16 Pro',
      title: 'React Native Experimental (Improved Chrome Reloads)',
      description: 'Hermes React Native Bridgeless',
      webSocketDebuggerUrl: 'ws://127.0.0.1:8081/inspector/debug?device=dev-leased&page=2',
      reactNative: { logicalDeviceId: 'dev-leased' },
    },
  ];
  const selected = selectLeasedCdpTarget(targets, {
    bundleId: 'net.siteed.farmslot.development',
    platform: 'ios',
    expectedDeviceName: 'iPhone 16 Pro',
  });
  assert.equal(selected?.id, 'dev-leased-2');

  const duplicateDeviceTargets = [
    ...targets,
    {
      id: 'dev-duplicate-2',
      appId: 'net.siteed.farmslot.development',
      deviceName: 'iPhone 16 Pro',
      title: 'React Native Experimental (Improved Chrome Reloads)',
      description: 'Hermes React Native Bridgeless',
      webSocketDebuggerUrl: 'ws://127.0.0.1:8081/inspector/debug?device=dev-duplicate&page=2',
      reactNative: { logicalDeviceId: 'dev-duplicate' },
    },
  ];
  assert.throws(
    () =>
      selectLeasedCdpTarget(duplicateDeviceTargets, {
        bundleId: 'net.siteed.farmslot.development',
        platform: 'ios',
        expectedDeviceName: 'iPhone 16 Pro',
      }),
    /Ambiguous Metro CDP targets/,
  );

  const explicit = selectLeasedCdpTarget(duplicateDeviceTargets, {
    bundleId: 'net.siteed.farmslot.development',
    platform: 'ios',
    expectedDeviceName: 'iPhone 16 Pro',
    explicitTargetId: 'dev-duplicate-2',
  });
  assert.equal(explicit?.id, 'dev-duplicate-2');

  const missing = selectLeasedCdpTarget(targets, {
    bundleId: 'net.siteed.farmslot.development',
    platform: 'ios',
    expectedDeviceName: 'iPhone 17 Air',
  });
  assert.equal(missing, null);
});

test('isRecoverableCdpError retries only known transient CDP errors and surfaces syntax/parse errors', () => {
  assert.equal(isRecoverableCdpError(new SyntaxError('Unexpected token < in JSON')), false);
  assert.equal(isRecoverableCdpError(new Error('Ambiguous Metro CDP targets')), false);
  assert.equal(isRecoverableCdpError(Object.assign(new Error('No target'), { status: 2 })), true);
  assert.equal(
    isRecoverableCdpError(Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' })),
    true,
  );
  assert.equal(isRecoverableCdpError(new Error('Metro CDP closed (1006): ')), true);
  assert.equal(
    isRecoverableCdpError(Object.assign(new Error('Metro unreachable'), { cdpTransient: true })),
    true,
  );
});

test('isFreshConnectedSnapshot requires a newer connectionGeneration and fixture RPC proof', () => {
  const base = {
    status: 'connected',
    connectionState: 'connected',
    connectionGeneration: 2,
    gatewayOrigin: 'ws://127.0.0.1:18791',
    clientGatewayOrigin: 'ws://127.0.0.1:18791',
    activeProfileId: 'profile-new',
    fixtureItemFound: true,
  };
  const expectation = {
    expectedOrigin: 'ws://127.0.0.1:18791',
    priorProfileId: 'profile-old',
    priorConnectionGeneration: 1,
  };
  assert.equal(isFreshConnectedSnapshot(base, expectation), true);
  assert.equal(isFreshConnectedSnapshot({ ...base, connectionGeneration: 1 }, expectation), false);
  assert.equal(isFreshConnectedSnapshot({ ...base, fixtureItemFound: false }, expectation), false);
  assert.equal(
    isFreshConnectedSnapshot({ ...base, clientGatewayOrigin: 'ws://127.0.0.1:7801' }, expectation),
    false,
  );
  assert.equal(
    isFreshConnectedSnapshot({ ...base, activeProfileId: 'profile-old' }, expectation),
    false,
  );
});
