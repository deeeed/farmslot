import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { WebSocketServer } from 'ws';

import {
  assertExpectedGatewayUrlField,
  assertMetroIsolatedWhileTerminated,
  assertNoFatalConnectionProbeError,
  assertObservedGatewayUrlMatches,
  assertOnlyLeasedSimulatorRunningApp,
  assertValidatedCdpWebSocketUrl,
  assertWrongUrlRefusalError,
  assertWrongUrlRefusalSnapshot,
  capCdpAttemptTimeoutMs,
  evalCdpWebSocket,
  evaluateBaselineProbe,
  extractSimulatorUdidFromUri,
  GATEWAY_URL_MISMATCH_REFUSAL_CODE,
  isBundleRunningInLaunchctlList,
  isFreshConnectedSnapshot,
  isLoopbackMetroOrigin,
  isRecoverableCdpError,
  isRecoverableConnectionProofRpcError,
  normalizeGatewayOriginCompat,
  parseBundlePidsFromLaunchctlList,
  parseSlotMetroTcpSnapshot,
  probeVerifiedCdpTarget,
  readMetroJsonListResponse,
  resolveMetroCdpRequestOrigin,
  resolveSimulatorUdid,
  resolveSlotMetroOrigin,
  runCdpEval,
  sanitizeDiagnosticText,
  sanitizeGatewayOrigin,
  selectLeasedCdpCandidates,
  selectLeasedCdpTarget,
  selectVerifiedCdpAttachCandidate,
} from './backlog-review-proof.mjs';

test('sanitizeGatewayOrigin and normalizeGatewayOriginCompat agree on default ports and credentials', () => {
  const cases = [
    ['ws://alice:super-secret@127.0.0.1:18791/ws?token=fs_live_abc#frag', 'ws://127.0.0.1:18791'],
    ['ws://127.0.0.1:80/ws', 'ws://127.0.0.1'],
    ['wss://user:pass@example.com:443/path?a=1', 'wss://example.com'],
    ['wss://user:pass@[::1]:7801/path', 'wss://[::1]:7801'],
    ['http://localhost:80/x', 'http://localhost'],
    ['https://example.com:443', 'https://example.com'],
    ['javascript:alert(1)', '<invalid-url>'],
    ['not-a-url', '<invalid-url>'],
    ['   ', null],
    [null, null],
  ];
  const inAppEval = new Function(
    'raw',
    `const sanitizeOrigin = ${normalizeGatewayOriginCompat.toString()}; return sanitizeOrigin(raw);`,
  );
  for (const [input, expected] of cases) {
    assert.equal(sanitizeGatewayOrigin(input), expected, `sanitizeGatewayOrigin(${String(input)})`);
    assert.equal(
      normalizeGatewayOriginCompat(input),
      expected,
      `normalizeGatewayOriginCompat(${String(input)})`,
    );
    assert.equal(inAppEval(input), expected, `inAppEval(${String(input)})`);
  }
});

test('extractSimulatorUdidFromUri extracts leased CoreSimulator UDIDs only', () => {
  assert.equal(
    extractSimulatorUdidFromUri(
      'file:///Users/dev/Library/Developer/CoreSimulator/Devices/11111111-2222-3333-4444-555555555555/data/Containers/Data/Application/AAAA/Documents/',
    ),
    '11111111-2222-3333-4444-555555555555',
  );
  assert.equal(extractSimulatorUdidFromUri('file:///data/user/0/net.siteed.farmslot/files/'), null);
  assert.equal(extractSimulatorUdidFromUri(null), null);
});

test('runCdpEval pipes stderr and redacts credentialed URLs on fatal and transient errors', () => {
  let capturedOptions = null;
  assert.throws(
    () =>
      runCdpEval('/tmp/cdp-eval.mjs', 'target-1', 'return 1;', 5000, (_cmd, _args, opts) => {
        capturedOptions = opts;
        throw Object.assign(new Error('Command failed: ws://alice:topsecret@127.0.0.1:7801/ws'), {
          status: 1,
          stderr: 'SyntaxError near wss://bob:hunter2@gateway.example.com:7801/?token=xyz',
        });
      }),
    (error) => {
      assert.deepEqual(capturedOptions?.stdio, ['ignore', 'pipe', 'pipe']);
      assert(!error.message.includes('topsecret'));
      assert(!error.message.includes('hunter2'));
      assert(!error.message.includes('token=xyz'));
      assert(!String(error.stderr ?? '').includes('hunter2'));
      assert.match(error.message, /wss:\/\/gateway\.example\.com:7801/);
      assert.equal(isRecoverableCdpError(error), false);
      return true;
    },
  );

  // Transient CDP stderr containing a URL must retain retry eligibility after redaction.
  assert.throws(
    () =>
      runCdpEval('/tmp/cdp-eval.mjs', 'target-1', 'return 1;', 5000, () => {
        throw Object.assign(new Error('Command failed'), {
          status: 1,
          stderr:
            'Metro CDP closed (1006) while inspecting ws://alice:topsecret@127.0.0.1:8081/inspector/debug?token=xyz',
        });
      }),
    (error) => {
      assert(!error.message.includes('topsecret'));
      assert(!error.message.includes('token=xyz'));
      assert.match(error.message, /ws:\/\/127\.0\.0\.1:8081/);
      assert.equal(isRecoverableCdpError(error), true);
      return true;
    },
  );
});

test('isLoopbackMetroOrigin and resolveSlotMetroOrigin bind CDP listing to the slot METRO_PORT', () => {
  assert.equal(isLoopbackMetroOrigin('http://127.0.0.1:8081'), true);
  assert.equal(isLoopbackMetroOrigin('http://localhost:8081'), true);
  assert.equal(isLoopbackMetroOrigin('http://192.168.1.50:8081'), false);
  assert.equal(resolveSlotMetroOrigin({ METRO_PORT: '8084' }), 'http://127.0.0.1:8084');
  assert.equal(
    resolveSlotMetroOrigin({
      METRO_PORT: '8084',
      FARMSLOT_METRO_ORIGIN: 'http://localhost:8084/',
    }),
    'http://localhost:8084',
  );
  assert.throws(
    () =>
      resolveSlotMetroOrigin({
        METRO_PORT: '8084',
        FARMSLOT_METRO_ORIGIN: 'http://127.0.0.1:8081',
      }),
    /does not match the slot's loopback METRO_PORT \(8084\)/,
  );
  assert.throws(
    () => resolveSlotMetroOrigin({ FARMSLOT_METRO_ORIGIN: 'http://127.0.0.1:8081' }),
    /METRO_PORT must come from/,
  );
  assert.equal(
    resolveSlotMetroOrigin(
      { METRO_PORT: '8084', FARMSLOT_METRO_ORIGIN: 'http://127.0.0.1:8081/' },
      { explicitTargetId: 'sim-explicit-2' },
    ),
    'http://127.0.0.1:8081',
  );
  const candidates = selectLeasedCdpCandidates(
    [
      {
        id: 'sim-a-2',
        appId: 'net.siteed.farmslot.development',
        deviceName: 'iPhone 16 Pro',
        description: 'Hermes React Native Bridgeless',
        webSocketDebuggerUrl: 'ws://127.0.0.1:8081/inspector/debug?device=sim-a&page=2',
        reactNative: { logicalDeviceId: 'sim-a' },
      },
      {
        id: 'sim-b-2',
        appId: 'net.siteed.farmslot.development',
        deviceName: 'iPhone 16 Pro',
        description: 'Hermes React Native Bridgeless',
        webSocketDebuggerUrl: 'ws://127.0.0.1:8081/inspector/debug?device=sim-b&page=2',
        reactNative: { logicalDeviceId: 'sim-b' },
      },
    ],
    {
      bundleId: 'net.siteed.farmslot.development',
      platform: 'ios',
      expectedDeviceName: 'iPhone 16 Pro',
    },
  );
  assert.deepEqual(
    candidates.map((c) => c.id),
    ['sim-a-2', 'sim-b-2'],
  );

  const udidCandidates = selectLeasedCdpCandidates(
    [
      {
        id: 'sim-renamed-2',
        appId: 'net.siteed.farmslot.development',
        deviceName: 'My Custom Simulator Name',
        description: 'Hermes React Native Bridgeless',
        webSocketDebuggerUrl: 'ws://127.0.0.1:8081/inspector/debug?device=sim-renamed&page=2',
        reactNative: { logicalDeviceId: 'sim-renamed' },
      },
      {
        id: 'sim-expected-2',
        appId: 'net.siteed.farmslot.development',
        deviceName: 'iPhone 16 Pro',
        description: 'Hermes React Native Bridgeless',
        webSocketDebuggerUrl: 'ws://127.0.0.1:8081/inspector/debug?device=sim-expected&page=2',
        reactNative: { logicalDeviceId: 'sim-expected' },
      },
    ],
    {
      bundleId: 'net.siteed.farmslot.development',
      platform: 'ios',
      expectedDeviceName: 'iPhone 16 Pro',
      matchAllBundleTargetsForUdid: true,
    },
  );
  assert.deepEqual(
    udidCandidates.map((c) => c.id),
    ['sim-expected-2', 'sim-renamed-2'],
  );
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
  assert.equal(thrown.code, GATEWAY_URL_MISMATCH_REFUSAL_CODE);

  // Subprocess-shaped refusal stderr (including the ws:// URL) must still be recognized as the
  // dedicated URL mismatch refusal, while unrelated URL errors fail with redacted diagnostics.
  assert.doesNotThrow(() =>
    assertWrongUrlRefusalError({
      status: 1,
      message: 'Command failed: node backlog-review-proof.mjs fill-token --port 18791',
      stderr: `Error: ${thrown.message}\n    at assertExpectedGatewayUrlField`,
    }),
  );
  assert.throws(
    () =>
      assertWrongUrlRefusalError({
        status: 1,
        message: 'Command failed',
        stderr: 'Unexpected failure against ws://alice:hunter2@127.0.0.1:18791/ws?token=fs_secret',
      }),
    (err) => {
      assert.match(err.message, /ERR_GATEWAY_URL_MISMATCH_REFUSAL/);
      assert(!err.message.includes('hunter2'));
      assert(!err.message.includes('fs_secret'));
      return true;
    },
  );
});

test('sanitizeDiagnosticText redacts credentialed URLs including IPv6, parentheses, and backslashes', () => {
  const sanitized = sanitizeDiagnosticText(
    'Failed connecting to wss://bob:hunter2@gateway.example.com:7801/api?token=abc',
  );
  assert(!sanitized.includes('hunter2'));
  assert(!sanitized.includes('token=abc'));
  assert.match(sanitized, /wss:\/\/gateway\.example\.com:7801/);

  const ipv6AndParens = sanitizeDiagnosticText(
    'Handshake failed ("ws://o\'reilly:p"ass(1)@[::1]:18791/ws?token=fs_secret_999&mode=test").',
  );
  assert(!ipv6AndParens.includes("o'reilly"));
  assert(!ipv6AndParens.includes('ass(1)'));
  assert(!ipv6AndParens.includes('fs_secret_999'));
  assert(!ipv6AndParens.includes('mode=test'));
  assert.match(ipv6AndParens, /raw output redacted/);

  const backslashUrl = sanitizeDiagnosticText(
    'Failed dialing wss://bob:hunter2@gateway.example.com:7801\\secret\\path?token=fs_secret_backslash',
  );
  assert(!backslashUrl.includes('hunter2'));
  assert(!backslashUrl.includes('secret'));
  assert(!backslashUrl.includes('fs_secret_backslash'));
  assert.match(backslashUrl, /wss:\/\/gateway\.example\.com:7801 \(raw output redacted\)/);
  assert.equal(
    normalizeGatewayOriginCompat('wss://gateway.example.com:7801\\secret\\path'),
    '<invalid-url>',
  );
  assert.equal(
    normalizeGatewayOriginCompat('ws://127.0.0.1\\@evil.example/secret'),
    '<invalid-url>',
  );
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

  assert.throws(
    () =>
      selectLeasedCdpTarget(
        [
          ...duplicateDeviceTargets,
          {
            id: 'dev-preview-2',
            appId: 'net.siteed.farmslot.preview',
            deviceName: 'iPhone 16 Pro',
            description: 'Hermes React Native Bridgeless',
            webSocketDebuggerUrl: 'ws://127.0.0.1:8081/inspector/debug?device=dev-preview&page=2',
            reactNative: { logicalDeviceId: 'dev-preview' },
          },
        ],
        {
          bundleId: 'net.siteed.farmslot.development',
          platform: 'ios',
          expectedDeviceName: 'iPhone 16 Pro',
          explicitTargetId: 'dev-preview-2',
        },
      ),
    /belongs to app net\.siteed\.farmslot\.preview, expected net\.siteed\.farmslot\.development/,
  );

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
  assert.equal(isRecoverableCdpError(new Error('Metro CDP list failed: HTTP 404')), false);
  assert.equal(isRecoverableCdpError(new Error('Metro CDP list failed: HTTP 401')), false);
  assert.equal(isRecoverableCdpError(new Error('Metro CDP list failed: HTTP 503')), true);
  assert.equal(isRecoverableCdpError(new Error('Metro CDP list failed: HTTP 429')), true);
  assert.equal(
    isRecoverableCdpError(Object.assign(new Error('Metro unreachable'), { cdpTransient: true })),
    true,
  );
});

test('assertWrongUrlRefusalSnapshot requires observable wrong URL and observable empty secret field', () => {
  const validScreen = {
    nodes: [
      { identifier: 'companion-native-profile-url', value: 'ws://127.0.0.1:1' },
      { identifier: 'companion-native-profile-secret', value: '', placeholder: 'Token' },
    ],
  };
  assert.doesNotThrow(() =>
    assertWrongUrlRefusalSnapshot(validScreen, {
      expectedWrongUrl: 'ws://127.0.0.1:1',
      token: 'fs_fixture_secret',
    }),
  );
  assert.throws(
    () =>
      assertWrongUrlRefusalSnapshot(
        { nodes: [{ identifier: 'companion-native-profile-url', value: 'ws://127.0.0.1:1' }] },
        { expectedWrongUrl: 'ws://127.0.0.1:1', token: 'fs_fixture_secret' },
      ),
    /companion-native-profile-secret to be observable/,
  );
  assert.doesNotThrow(() =>
    assertWrongUrlRefusalSnapshot(
      {
        nodes: [
          { identifier: 'companion-native-profile-url', value: 'ws://127.0.0.1:1' },
          { identifier: 'companion-native-profile-secret' },
        ],
      },
      { expectedWrongUrl: 'ws://127.0.0.1:1', token: 'fs_fixture_secret' },
    ),
  );
  assert.throws(
    () =>
      assertWrongUrlRefusalSnapshot(
        {
          nodes: [
            { identifier: 'companion-native-profile-url', value: 'ws://127.0.0.1:1' },
            { identifier: 'companion-native-profile-secret', value: 123 },
          ],
        },
        { expectedWrongUrl: 'ws://127.0.0.1:1', token: 'fs_fixture_secret' },
      ),
    /value to be omitted or a string/,
  );
  assert.throws(
    () =>
      assertWrongUrlRefusalSnapshot(
        {
          nodes: [
            { identifier: 'companion-native-profile-url', value: 'ws://127.0.0.1:1' },
            { identifier: 'companion-native-profile-secret', value: 'fs_fixture_secret' },
          ],
        },
        { expectedWrongUrl: 'ws://127.0.0.1:1', token: 'fs_fixture_secret' },
      ),
    /must not receive the fixture token/,
  );
});

test('isFreshConnectedSnapshot requires a newly created persisted profile, newer generation, and fixture RPC proof', () => {
  const base = {
    status: 'connected',
    connectionState: 'connected',
    connectionGeneration: 2,
    gatewayOrigin: 'ws://127.0.0.1:18791',
    clientGatewayOrigin: 'ws://127.0.0.1:18791',
    activeProfileId: 'profile-new',
    profilePersisted: true,
    fixtureItemFound: true,
  };
  const expectation = {
    expectedOrigin: 'ws://127.0.0.1:18791',
    priorProfileId: 'profile-old',
    priorProfileIds: ['profile-old', 'profile-existing-fixture'],
    priorConnectionGeneration: 1,
  };
  assert.equal(isFreshConnectedSnapshot(base, expectation), true);
  assert.equal(
    isFreshConnectedSnapshot({ ...base, activeProfileId: 'profile-existing-fixture' }, expectation),
    false,
  );
  assert.equal(isFreshConnectedSnapshot({ ...base, profilePersisted: false }, expectation), false);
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

test('assertNoFatalConnectionProbeError fails fast on storage parse errors and permanent RPC refusals', () => {
  assert.doesNotThrow(() =>
    assertNoFatalConnectionProbeError({ rpcError: null, storageError: null }),
  );
  assert.equal(isRecoverableConnectionProofRpcError('Gateway client not connected'), true);
  assert.equal(isRecoverableConnectionProofRpcError('Gateway is unreachable'), true);
  assert.equal(
    isRecoverableConnectionProofRpcError('Gateway identity changed before request'),
    true,
  );
  assert.equal(
    isRecoverableConnectionProofRpcError('Gateway identity changed during request'),
    true,
  );
  assert.equal(isRecoverableConnectionProofRpcError('Request timed out after 5000ms'), true);
  assert.doesNotThrow(() =>
    assertNoFatalConnectionProbeError({ rpcError: 'Gateway client not connected' }),
  );
  assert.doesNotThrow(() =>
    assertNoFatalConnectionProbeError({ rpcError: 'Gateway is unreachable' }),
  );
  assert.doesNotThrow(() =>
    assertNoFatalConnectionProbeError({ rpcError: 'Gateway identity changed during request' }),
  );
  assert.throws(
    () =>
      assertNoFatalConnectionProbeError({
        storageError: 'SyntaxError: Unexpected token x in JSON at position 0',
      }),
    /Companion profile storage read failed while connected/,
  );
  assert.throws(
    () =>
      assertNoFatalConnectionProbeError({
        rpcError: 'Unauthorized: invalid token for ws://alice:secret@127.0.0.1:18791/ws?token=xyz',
      }),
    (error) => {
      assert.match(error.message, /Companion fixture backlog\.list RPC failed permanently/);
      assert(!error.message.includes('secret'));
      assert(!error.message.includes('token=xyz'));
      return true;
    },
  );
});

test('resolveSlotMetroOrigin rejects path/query/credential overrides and runCdpEval forwards validated metroOrigin', () => {
  assert.throws(
    () =>
      resolveSlotMetroOrigin({
        METRO_PORT: '8081',
        FARMSLOT_METRO_ORIGIN: 'http://127.0.0.1:8081/prefix',
      }),
    /bare loopback http origin/,
  );
  assert.throws(
    () =>
      resolveSlotMetroOrigin({
        METRO_PORT: '8081',
        FARMSLOT_METRO_ORIGIN: 'http://127.0.0.1:8081?debug=1',
      }),
    /bare loopback http origin/,
  );
  assert.throws(
    () =>
      resolveSlotMetroOrigin(
        {
          METRO_PORT: '8081',
          FARMSLOT_METRO_ORIGIN: 'http://10.0.0.5:8081/subpath',
        },
        { explicitTargetId: 'target-1' },
      ),
    /bare http\(s\) origin/,
  );
  assert.equal(
    resolveSlotMetroOrigin(
      {
        METRO_PORT: '8081',
        FARMSLOT_METRO_ORIGIN: 'http://10.0.0.5:8081/',
      },
      { explicitTargetId: 'target-1' },
    ),
    'http://10.0.0.5:8081',
  );
  let observedEnv = null;
  const output = runCdpEval(
    'cdp-eval.mjs',
    'target-1',
    '1+1',
    5000,
    (_cmd, _args, options) => {
      observedEnv = options.env;
      return '2\n';
    },
    { metroOrigin: 'http://127.0.0.1:8081' },
  );
  assert.equal(output, '2');
  assert.equal(observedEnv.FARMSLOT_METRO_ORIGIN, 'http://127.0.0.1:8081');
  assert.equal(observedEnv.FARMSLOT_CDP_TARGET_ID, 'target-1');
});

test('evaluateBaselineProbe retries when simulatorUdid is not ready yet (including matched: false) and fails fast on foreign UDID', () => {
  const expected = '11111111-2222-3333-4444-555555555555';
  const missingUdid = evaluateBaselineProbe(
    { matched: false, simulatorUdid: null },
    expected,
    'target-1',
  );
  assert.equal(missingUdid.ready, false);
  assert.match(missingUdid.reason, /not ready yet/);

  assert.throws(
    () =>
      evaluateBaselineProbe(
        {
          matched: false,
          simulatorUdid: 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE',
        },
        expected,
        'target-1',
      ),
    /belongs to simulator AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE/,
  );
  assert.deepEqual(
    evaluateBaselineProbe({ initialized: true, simulatorUdid: expected, matched: true }, expected),
    { ready: true, reason: null },
  );
});

test('assertMetroIsolatedWhileTerminated and selectVerifiedCdpAttachCandidate block shared Metro before attach', () => {
  const bundleId = 'net.siteed.farmslot.development';
  const expected = '11111111-2222-3333-4444-555555555555';
  const foreignTarget = {
    id: 'foreign-page',
    appId: bundleId,
    deviceName: 'iPhone 16 Pro',
    webSocketDebuggerUrl: 'ws://127.0.0.1:8081/inspector/debug?page=1',
  };
  assert.throws(
    () =>
      assertMetroIsolatedWhileTerminated([foreignTarget], {
        bundleId,
        metroOrigin: 'http://127.0.0.1:8081',
      }),
    /still has 1 active net\.siteed\.farmslot\.development client/,
  );
  assert.doesNotThrow(() =>
    assertMetroIsolatedWhileTerminated([], {
      bundleId,
      metroOrigin: 'http://127.0.0.1:8081',
    }),
  );

  // Without a verified isolation lease from relaunch-connect (or explicit FARMSLOT_CDP_TARGET_ID),
  // a single target on loopback Metro must NOT be attached.
  assert.throws(
    () =>
      selectVerifiedCdpAttachCandidate({
        targets: [foreignTarget],
        candidates: [foreignTarget],
        listOrigin: 'http://127.0.0.1:8081',
        bundleId,
        explicitTargetId: undefined,
        expectedSimulatorUdid: expected,
        expectedDeviceName: 'iPhone 16 Pro',
        relaunchLease: null,
      }),
    /without a verified per-device isolation lease/,
  );
  assert.throws(
    () =>
      selectVerifiedCdpAttachCandidate({
        targets: [foreignTarget],
        candidates: [foreignTarget],
        listOrigin: 'http://127.0.0.1:8081',
        bundleId,
        explicitTargetId: undefined,
        expectedSimulatorUdid: expected,
        expectedDeviceName: 'iPhone 16 Pro',
        relaunchLease: {
          verifiedIsolated: true,
          simulatorUdid: expected,
          metroOrigin: 'http://127.0.0.1:9999',
        },
      }),
    /without a verified per-device isolation lease/,
  );
  assert.equal(
    selectVerifiedCdpAttachCandidate({
      targets: [foreignTarget],
      candidates: [foreignTarget],
      listOrigin: 'http://127.0.0.1:8081',
      bundleId,
      explicitTargetId: undefined,
      expectedSimulatorUdid: expected,
      expectedDeviceName: 'iPhone 16 Pro',
      relaunchLease: {
        verifiedIsolated: true,
        simulatorUdid: expected,
        metroOrigin: 'http://127.0.0.1:8081',
      },
    }),
    foreignTarget,
  );
  assert.equal(
    selectVerifiedCdpAttachCandidate({
      targets: [foreignTarget],
      candidates: [foreignTarget],
      listOrigin: 'http://10.0.0.5:8081',
      bundleId,
      explicitTargetId: 'foreign-page',
      expectedSimulatorUdid: expected,
      expectedDeviceName: 'iPhone 16 Pro',
      relaunchLease: null,
    }),
    foreignTarget,
  );
});

test('resolveSlotMetroOrigin always requires METRO_PORT, capCdpAttemptTimeoutMs caps single attempts, and assertValidatedCdpWebSocketUrl binds WS to origin', () => {
  assert.throws(
    () =>
      resolveSlotMetroOrigin(
        { FARMSLOT_METRO_ORIGIN: 'http://10.0.0.5:8081' },
        { explicitTargetId: 'target-1' },
      ),
    /METRO_PORT must come from the Farmslot slot\/worktree port configuration/,
  );
  assert.equal(capCdpAttemptTimeoutMs(15_000, 5_000), 5_000);
  assert.equal(capCdpAttemptTimeoutMs(2_500, 5_000), 2_500);
  assert.equal(capCdpAttemptTimeoutMs(300, 5_000), 300);
  assert.equal(capCdpAttemptTimeoutMs(0, 5_000), 1);

  assert.equal(
    assertValidatedCdpWebSocketUrl(
      'ws://127.0.0.1:8081/inspector/debug?page=1',
      'http://127.0.0.1:8081',
    ),
    'ws://127.0.0.1:8081/inspector/debug?page=1',
  );
  assert.throws(
    () =>
      assertValidatedCdpWebSocketUrl(
        'ws://127.0.0.1:9999/inspector/debug?page=1',
        'http://127.0.0.1:8081',
      ),
    /does not match validated Metro origin/,
  );
  assert.throws(
    () =>
      assertValidatedCdpWebSocketUrl(
        'ws://user:pass@127.0.0.1:8081/inspector/debug?page=1',
        'http://127.0.0.1:8081',
      ),
    /does not match validated Metro origin/,
  );
});

test('resolveSimulatorUdid resolves simulator names to UDIDs and readMetroJsonListResponse retries body transport errors only', async () => {
  const simctlDevices = {
    devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-18-0': [
        {
          name: 'iPhone 16 Pro',
          udid: '11111111-2222-3333-4444-555555555555',
          state: 'Booted',
          isAvailable: true,
        },
        {
          name: 'iPhone 16 Pro',
          udid: 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE',
          state: 'Shutdown',
          isAvailable: true,
        },
        {
          name: 'iPhone 15',
          udid: '99999999-8888-7777-6666-555555555555',
          state: 'Shutdown',
          isAvailable: true,
        },
      ],
    },
  };
  assert.equal(
    resolveSimulatorUdid('11111111-2222-3333-4444-555555555555', simctlDevices),
    '11111111-2222-3333-4444-555555555555',
  );
  assert.equal(
    resolveSimulatorUdid('iPhone 16 Pro', simctlDevices),
    '11111111-2222-3333-4444-555555555555',
  );
  assert.equal(
    resolveSimulatorUdid('iPhone 15', simctlDevices),
    '99999999-8888-7777-6666-555555555555',
  );
  assert.throws(
    () => resolveSimulatorUdid('Nonexistent Phone', simctlDevices),
    /Could not resolve simulator/,
  );

  await assert.rejects(
    readMetroJsonListResponse({
      json: async () => {
        throw new Error('socket hang up');
      },
    }),
    (err) => err instanceof Error && err.cdpTransient === true,
  );
  await assert.rejects(
    readMetroJsonListResponse({
      json: async () => {
        throw new SyntaxError(
          'Unexpected token < in JSON: <html>ws://user:secret@10.0.0.1:8081</html>',
        );
      },
    }),
    (err) =>
      err instanceof SyntaxError &&
      err.cdpTransient !== true &&
      /malformed JSON/u.test(err.message) &&
      !err.message.includes('secret') &&
      !err.message.includes('10.0.0.1'),
  );
});

test('evalCdpWebSocket rejects malformed and non-object CDP frames cleanly through cleanup without leaking frame text', async () => {
  for (const rawFrame of ['not-json-fs_live_secret_frame', 'null', '[1,2,3]', '"raw-string"']) {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise((resolve) => wss.once('listening', resolve));
    const { port } = wss.address();
    wss.on('connection', (socket) => {
      socket.once('message', () => {
        socket.send(rawFrame);
      });
    });
    try {
      const origin = `http://127.0.0.1:${port}`;
      await assert.rejects(
        evalCdpWebSocket(
          `ws://127.0.0.1:${port}/inspector/debug?page=1`,
          origin,
          'return 1;',
          2000,
        ),
        (err) =>
          err instanceof Error &&
          /malformed protocol frame/u.test(err.message) &&
          !err.message.includes('fs_live_secret_frame') &&
          !isRecoverableCdpError(err),
      );
    } finally {
      await new Promise((resolve) => wss.close(resolve));
    }
  }
});

test('evalCdpWebSocket fails fast on permanent HTTP 403 handshake and Runtime.enable errors', async () => {
  // 1. HTTP 403 WebSocket upgrade rejection must NOT be marked transient.
  const server = http.createServer((_req, res) => {
    res.writeHead(403, 'Forbidden');
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const origin = `http://127.0.0.1:${port}`;
    await assert.rejects(
      evalCdpWebSocket(`ws://127.0.0.1:${port}/inspector/debug?page=1`, origin, 'return 1;', 2000),
      (err) => err instanceof Error && !isRecoverableCdpError(err),
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // 2. Permanent Runtime.enable protocol error must NOT be marked transient.
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => wss.once('listening', resolve));
  const wsPort = wss.address().port;
  wss.on('connection', (socket) => {
    socket.on('message', (buf) => {
      const msg = JSON.parse(String(buf));
      if (msg.method === 'Runtime.enable') {
        socket.send(
          JSON.stringify({ id: msg.id, error: { code: -32601, message: 'Method not found' } }),
        );
      }
    });
  });
  try {
    const origin = `http://127.0.0.1:${wsPort}`;
    await assert.rejects(
      evalCdpWebSocket(
        `ws://127.0.0.1:${wsPort}/inspector/debug?page=1`,
        origin,
        'return 1;',
        2000,
      ),
      (err) =>
        err instanceof Error &&
        /Method not found/u.test(err.message) &&
        !isRecoverableCdpError(err),
    );
  } finally {
    await new Promise((resolve) => wss.close(resolve));
  }
});

test('assertOnlyLeasedSimulatorRunningApp binds TCP clients to this slot Metro listener, blocks physical/adb/foreign clients, and enforces the deadline', () => {
  const leased = '11111111-2222-3333-4444-555555555555';
  const foreign = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
  const bundleId = 'net.siteed.farmslot.development';
  const metroOrigin = 'http://127.0.0.1:8091';
  const bootedDevices = {
    devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [
        { udid: leased, name: 'slot-1', state: 'Booted', isAvailable: true },
        { udid: foreign, name: 'slot-2', state: 'Booted', isAvailable: true },
      ],
    },
  };

  assert.equal(
    isBundleRunningInLaunchctlList(
      `1234\t0\tUIKitApplication:${bundleId}[abcd][rb-legacy]\n-\t0\tUIKitApplication:other.app[1234]`,
      bundleId,
    ),
    true,
  );
  assert.deepEqual(
    Array.from(
      parseBundlePidsFromLaunchctlList(
        `4242\t0\tUIKitApplication:${bundleId}[abcd][rb-legacy]\n256\t0\tUIKitApplication:io.metamask.MetaMask[dee4]`,
        bundleId,
      ),
    ),
    [4242],
  );

  // Exact 4-tuple pairing: foreign simulator connected to a DIFFERENT host (10.0.0.5:8091)
  // is NOT counted as connected to our local Metro listener (pid 999), while our leased
  // simulator (pid 4242) IS matched, and a LAN physical device (192.168.1.50:54321) IS flagged.
  const snapshot = parseSlotMetroTcpSnapshot(
    [
      'p999',
      'f10',
      'n*:8091',
      'TST=LISTEN',
      'f11',
      'n127.0.0.1:8091->127.0.0.1:52001',
      'TST=ESTABLISHED',
      'f12',
      'n192.168.1.10:8091->192.168.1.50:54321',
      'TST=ESTABLISHED',
      'p4242',
      'f21',
      'n127.0.0.1:52001->127.0.0.1:8091',
      'TST=ESTABLISHED',
      'p8888',
      'f31',
      'n10.0.0.2:55000->10.0.0.5:8091',
      'TST=ESTABLISHED',
    ].join('\n'),
    '8091',
  );
  assert.deepEqual(Array.from(snapshot.listenerPids), [999]);
  assert.deepEqual(Array.from(snapshot.clientPids), [4242]);
  assert.deepEqual(snapshot.unknownPeers, ['192.168.1.50:54321']);

  // Parallel slots & remote-host simulator on same port: only leased pid 4242 + selfPid 777
  // are connected to this slot's Metro listener -> PASSES!
  assertOnlyLeasedSimulatorRunningApp({
    expectedSimulatorUdid: leased,
    bundleId,
    metroOrigin,
    selfPid: 777,
    simctlBootedDevices: bootedDevices,
    listLaunchctl: (udid) =>
      udid === leased
        ? `4242\t0\tUIKitApplication:${bundleId}[abcd][rb-legacy]`
        : `8888\t0\tUIKitApplication:${bundleId}[ef01][rb-legacy]`,
    inspectMetroTcp: (port) => {
      assert.equal(port, '8091');
      return { listenerPids: new Set([999]), clientPids: new Set([4242, 777]), unknownPeers: [] };
    },
  });

  // Refuses fatally BEFORE CDP attach if a physical LAN device is connected to this Metro listener.
  assert.throws(
    () =>
      assertOnlyLeasedSimulatorRunningApp({
        expectedSimulatorUdid: leased,
        bundleId,
        metroOrigin,
        selfPid: 777,
        simctlBootedDevices: bootedDevices,
        listLaunchctl: () => `4242\t0\tUIKitApplication:${bundleId}[abcd][rb-legacy]`,
        inspectMetroTcp: () => ({
          listenerPids: new Set([999]),
          clientPids: new Set([4242]),
          unknownPeers: ['192.168.1.50:54321'],
        }),
      }),
    (err) =>
      err instanceof Error &&
      /non-local or unverified peer/u.test(err.message) &&
      !isRecoverableCdpError(err),
  );

  // Refuses fatally BEFORE CDP attach if a foreign booted simulator is connected to this Metro listener.
  assert.throws(
    () =>
      assertOnlyLeasedSimulatorRunningApp({
        expectedSimulatorUdid: leased,
        bundleId,
        metroOrigin,
        selfPid: 777,
        simctlBootedDevices: bootedDevices,
        listLaunchctl: (udid) =>
          udid === leased
            ? `4242\t0\tUIKitApplication:${bundleId}[abcd][rb-legacy]`
            : `8888\t0\tUIKitApplication:${bundleId}[ef01][rb-legacy]`,
        inspectMetroTcp: () => ({
          listenerPids: new Set([999]),
          clientPids: new Set([4242, 8888]),
          unknownPeers: [],
        }),
      }),
    (err) =>
      err instanceof Error &&
      /foreign booted simulator .* is connected to this slot Metro/u.test(err.message) &&
      !isRecoverableCdpError(err),
  );

  // Refuses fatally BEFORE CDP attach if an adb client PID is connected to this slot Metro listener.
  assert.throws(
    () =>
      assertOnlyLeasedSimulatorRunningApp({
        expectedSimulatorUdid: leased,
        bundleId,
        metroOrigin,
        selfPid: 777,
        simctlBootedDevices: bootedDevices,
        listLaunchctl: (udid) =>
          udid === leased
            ? `4242\t0\tUIKitApplication:${bundleId}[abcd][rb-legacy]`
            : `256\t0\tUIKitApplication:io.metamask.MetaMask[dee4]`,
        inspectMetroTcp: () => ({
          listenerPids: new Set([999]),
          clientPids: new Set([4242, 5150]),
          unknownPeers: [],
        }),
        inspectPidCommand: (pid) => (pid === 5150 ? '/opt/homebrew/bin/adb' : ''),
      }),
    (err) =>
      err instanceof Error &&
      /unexpected adb client PID \(5150\)/u.test(err.message) &&
      !isRecoverableCdpError(err),
  );

  // Retries (transient, without attaching) if a short-lived local HTTP health check (e.g. curl /status)
  // is caught during the lsof snapshot rather than permanently failing a healthy isolated Metro.
  assert.throws(
    () =>
      assertOnlyLeasedSimulatorRunningApp({
        expectedSimulatorUdid: leased,
        bundleId,
        metroOrigin,
        selfPid: 777,
        simctlBootedDevices: bootedDevices,
        listLaunchctl: (udid) =>
          udid === leased
            ? `4242\t0\tUIKitApplication:${bundleId}[abcd][rb-legacy]`
            : `256\t0\tUIKitApplication:io.metamask.MetaMask[dee4]`,
        inspectMetroTcp: () => ({
          listenerPids: new Set([999]),
          clientPids: new Set([4242, 6161]),
          unknownPeers: [],
        }),
        inspectPidCommand: (pid) => (pid === 6161 ? '/usr/bin/curl' : ''),
      }),
    (err) =>
      err instanceof Error &&
      /temporarily connected/u.test(err.message) &&
      isRecoverableCdpError(err),
  );

  // Throws transient if the leased simulator is running bundleId but has not connected to this Metro port yet.
  assert.throws(
    () =>
      assertOnlyLeasedSimulatorRunningApp({
        expectedSimulatorUdid: leased,
        bundleId,
        metroOrigin,
        selfPid: 777,
        simctlBootedDevices: bootedDevices,
        listLaunchctl: () => `4242\t0\tUIKitApplication:${bundleId}[abcd][rb-legacy]`,
        inspectMetroTcp: () => ({
          listenerPids: new Set([999]),
          clientPids: new Set([777]),
          unknownPeers: [],
        }),
      }),
    (err) =>
      err instanceof Error &&
      /is not connected to http:\/\/127\.0\.0\.1:8091 yet/u.test(err.message) &&
      isRecoverableCdpError(err),
  );

  // Enforces the absolute deadline across subprocess checks and passes capped timeouts.
  let fakeNow = 1_000;
  const observedTimeouts = [];
  assert.throws(
    () =>
      assertOnlyLeasedSimulatorRunningApp({
        expectedSimulatorUdid: leased,
        bundleId,
        metroOrigin,
        deadlineMs: 2_500,
        now: () => fakeNow,
        selfPid: 777,
        simctlBootedDevices: bootedDevices,
        inspectMetroTcp: (_port, timeoutMs) => {
          observedTimeouts.push(timeoutMs);
          fakeNow = 2_600;
          return { listenerPids: new Set([999]), clientPids: new Set([4242]), unknownPeers: [] };
        },
        listLaunchctl: () => {
          assert.fail('must not invoke launchctl after deadline expires');
        },
      }),
    (err) =>
      err instanceof Error &&
      /Baseline readiness deadline exceeded/u.test(err.message) &&
      isRecoverableCdpError(err),
  );
  assert.deepEqual(observedTimeouts, [1_500]);
});

test('fill-token validates observed gateway URL before probing Metro CDP and refuses wrong URL fast', async () => {
  await assert.rejects(
    assertObservedGatewayUrlMatches(
      {
        capture: {
          snapshot: async () => ({
            nodes: [{ identifier: 'companion-native-profile-url', value: 'ws://127.0.0.1:1' }],
          }),
        },
      },
      { session: 'farmslot-test-1', platform: 'ios', target: 'mobile' },
      'ws://127.0.0.1:18791',
    ),
    (err) => err?.code === GATEWAY_URL_MISMATCH_REFUSAL_CODE,
  );

  const proofSource = fs.readFileSync(
    fileURLToPath(new URL('./backlog-review-proof.mjs', import.meta.url)),
    'utf8',
  );
  const fillTokenStart = proofSource.indexOf("} else if (phase === 'fill-token') {");
  const verifyConnectedStart = proofSource.indexOf("} else if (phase === 'verify-connected') {");
  assert.ok(fillTokenStart >= 0 && verifyConnectedStart > fillTokenStart);
  const fillTokenBody = proofSource.slice(fillTokenStart, verifyConnectedStart);
  const firstUrlCheckIdx = fillTokenBody.indexOf('await assertObservedGatewayUrlMatches(');
  const cdpBaselineLoopIdx = fillTokenBody.indexOf('const baselineDeadline = Date.now() + 15_000;');
  const secondUrlCheckIdx = fillTokenBody.lastIndexOf('await assertObservedGatewayUrlMatches(');
  const fillInteractionIdx = fillTokenBody.indexOf('await device.interactions.fill(');
  assert.ok(firstUrlCheckIdx > 0 && cdpBaselineLoopIdx > firstUrlCheckIdx);
  assert.ok(secondUrlCheckIdx > cdpBaselineLoopIdx && fillInteractionIdx > secondUrlCheckIdx);

  // verify-connected and fill-token both delegate to probeVerifiedCdpTarget so every attach
  // enforces lease, target identity, and simulator ownership before opening a WebSocket.
  assert.ok(fillTokenBody.includes('await probeVerifiedCdpTarget('));
  const verifyBody = proofSource.slice(verifyConnectedStart);
  assert.ok(verifyBody.includes('await probeVerifiedCdpTarget('));
});

test('resolveMetroCdpRequestOrigin uses a Metro-accepted Origin header for LAN and IPv6 probes', async () => {
  assert.equal(resolveMetroCdpRequestOrigin('http://127.0.0.1:8081'), 'http://127.0.0.1:8081');
  assert.equal(resolveMetroCdpRequestOrigin('http://localhost:8081'), 'http://localhost:8081');
  assert.equal(resolveMetroCdpRequestOrigin('http://[::1]:8081'), 'http://localhost:8081');
  assert.equal(resolveMetroCdpRequestOrigin('http://192.168.1.50:8081'), 'http://localhost:8081');
  assert.equal(resolveMetroCdpRequestOrigin('https://192.168.1.50:8443'), 'https://localhost:8443');

  // Verify over a real IPv6 loopback WebSocket server that evalCdpWebSocket keeps the socket
  // URL pinned to [::1] while presenting a Metro-accepted localhost Origin header.
  const wss = new WebSocketServer({ host: '::1', port: 0 });
  await new Promise((resolve) => wss.once('listening', resolve));
  const { port } = wss.address();
  let observedOrigin = null;
  wss.on('connection', (socket, req) => {
    observedOrigin = req.headers.origin ?? null;
    socket.on('message', (buf) => {
      const msg = JSON.parse(String(buf));
      if (msg.method === 'Runtime.enable') {
        socket.send(JSON.stringify({ id: msg.id, result: {} }));
      } else if (msg.method === 'Runtime.evaluate') {
        socket.send(JSON.stringify({ id: msg.id, result: { result: { objectId: 'obs-1' } } }));
      } else if (msg.method === 'Runtime.callFunctionOn') {
        socket.send(
          JSON.stringify({
            id: msg.id,
            result: { result: { value: { done: true, value: { ok: true } } } },
          }),
        );
      }
    });
  });
  try {
    const raw = await evalCdpWebSocket(
      `ws://[::1]:${port}/inspector/debug?page=1`,
      `http://[::1]:${port}`,
      'return { ok: true };',
      2000,
    );
    assert.deepEqual(JSON.parse(raw), { ok: true });
    assert.equal(observedOrigin, `http://localhost:${port}`);
  } finally {
    await new Promise((resolve) => wss.close(resolve));
  }
});

test('parseSlotMetroTcpSnapshot scopes peer checks to the selected Metro listener host', () => {
  const dualListenerLsof = [
    // Selected loopback Metro listener (pid 999) with ONLY leased simulator (pid 4242)
    'p999',
    'f10',
    'n127.0.0.1:8091',
    'TST=LISTEN',
    'f11',
    'n127.0.0.1:8091->127.0.0.1:52001',
    'TST=ESTABLISHED',
    'p4242',
    'f21',
    'n127.0.0.1:52001->127.0.0.1:8091',
    'TST=ESTABLISHED',
    // Separate unrelated LAN listener (pid 2000) on the same port with a remote LAN peer & local adb
    'p2000',
    'f10',
    'n192.168.1.10:8091',
    'TST=LISTEN',
    'f11',
    'n192.168.1.10:8091->192.168.1.50:54321',
    'TST=ESTABLISHED',
    'f12',
    'n192.168.1.10:8091->192.168.1.10:55555',
    'TST=ESTABLISHED',
    'p5150',
    'f31',
    'n192.168.1.10:55555->192.168.1.10:8091',
    'TST=ESTABLISHED',
  ].join('\n');

  const loopbackSnapshot = parseSlotMetroTcpSnapshot(dualListenerLsof, '8091', '127.0.0.1');
  assert.deepEqual(Array.from(loopbackSnapshot.listenerPids), [999]);
  assert.deepEqual(Array.from(loopbackSnapshot.clientPids), [4242]);
  assert.deepEqual(loopbackSnapshot.unknownPeers, []);

  // A wildcard listener (*:8091) still serves LAN interfaces, so its LAN peers are still caught.
  const wildcardSnapshot = parseSlotMetroTcpSnapshot(
    [
      'p999',
      'f10',
      'n*:8091',
      'TST=LISTEN',
      'f11',
      'n127.0.0.1:8091->127.0.0.1:52001',
      'TST=ESTABLISHED',
      'f12',
      'n192.168.1.10:8091->192.168.1.50:54321',
      'TST=ESTABLISHED',
      'p4242',
      'f21',
      'n127.0.0.1:52001->127.0.0.1:8091',
      'TST=ESTABLISHED',
    ].join('\n'),
    '8091',
    '127.0.0.1',
  );
  assert.deepEqual(Array.from(wildcardSnapshot.listenerPids), [999]);
  assert.deepEqual(Array.from(wildcardSnapshot.clientPids), [4242]);
  assert.deepEqual(wildcardSnapshot.unknownPeers, ['192.168.1.50:54321']);

  // assertOnlyLeasedSimulatorRunningApp forwards metroHost to inspectMetroTcp.
  let observedHost = null;
  const leased = '11111111-2222-3333-4444-555555555555';
  assertOnlyLeasedSimulatorRunningApp({
    expectedSimulatorUdid: leased,
    bundleId: 'net.siteed.farmslot.development',
    metroOrigin: 'http://127.0.0.1:8091',
    selfPid: 777,
    simctlBootedDevices: {
      devices: {
        'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [
          { udid: leased, name: 'slot-1', state: 'Booted', isAvailable: true },
        ],
      },
    },
    listLaunchctl: () => '4242\t0\tUIKitApplication:net.siteed.farmslot.development[abcd]',
    inspectMetroTcp: (port, _timeoutMs, host) => {
      assert.equal(port, '8091');
      observedHost = host;
      return loopbackSnapshot;
    },
  });
  assert.equal(observedHost, '127.0.0.1');
});

test('sanitizeDiagnosticText, evalCdpWebSocket, and assertNoFatalConnectionProbeError redact non-URL credentials from raw remote errors', async () => {
  const bearerLeak = sanitizeDiagnosticText(
    'Unauthorized: Authorization: Bearer fs_live_synthetic_999 password=synthetic_pw',
  );
  assert(!bearerLeak.includes('fs_live_synthetic_999'));
  assert(!bearerLeak.includes('synthetic_pw'));
  assert.match(bearerLeak, /raw output redacted/);

  assert.throws(
    () =>
      assertNoFatalConnectionProbeError({
        rpcError: 'Forbidden: Bearer fs_live_synthetic_999 password=synthetic_pw',
      }),
    (err) =>
      err instanceof Error &&
      !err.message.includes('fs_live_synthetic_999') &&
      !err.message.includes('synthetic_pw') &&
      /raw output redacted/u.test(err.message),
  );

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => wss.once('listening', resolve));
  const { port } = wss.address();
  wss.on('connection', (socket) => {
    socket.on('message', (buf) => {
      const msg = JSON.parse(String(buf));
      socket.send(
        JSON.stringify({
          id: msg.id,
          error: {
            code: -32000,
            message: 'Exception: Bearer fs_live_synthetic_999 password=synthetic_pw',
          },
        }),
      );
    });
  });
  try {
    await assert.rejects(
      evalCdpWebSocket(
        `ws://127.0.0.1:${port}/inspector/debug?page=1`,
        `http://127.0.0.1:${port}`,
        'return 1;',
        2000,
      ),
      (err) =>
        err instanceof Error &&
        !err.message.includes('fs_live_synthetic_999') &&
        !err.message.includes('synthetic_pw') &&
        /raw output redacted/u.test(err.message),
    );
  } finally {
    await new Promise((resolve) => wss.close(resolve));
  }
});

test('probeVerifiedCdpTarget refuses foreign targets, LAN peers, missing leases, and target drift before attaching to CDP', async () => {
  const leased = '11111111-2222-3333-4444-555555555555';
  const foreign = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
  const bundleId = 'net.siteed.farmslot.development';
  const bootedDevices = {
    devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [
        { udid: leased, name: 'slot-1', state: 'Booted', isAvailable: true },
        { udid: foreign, name: 'slot-2', state: 'Booted', isAvailable: true },
      ],
    },
  };

  let connections = 0;
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => wss.once('listening', resolve));
  const { port } = wss.address();
  wss.on('connection', (socket) => {
    connections += 1;
    socket.on('message', (buf) => {
      const msg = JSON.parse(String(buf));
      if (msg.method === 'Runtime.enable') {
        socket.send(JSON.stringify({ id: msg.id, result: {} }));
      } else if (msg.method === 'Runtime.evaluate') {
        socket.send(JSON.stringify({ id: msg.id, result: { result: { objectId: 'obs-1' } } }));
      } else if (msg.method === 'Runtime.callFunctionOn') {
        socket.send(
          JSON.stringify({
            id: msg.id,
            result: { result: { value: { done: true, value: { verified: true } } } },
          }),
        );
      }
    });
  });

  const listOrigin = `http://127.0.0.1:${port}`;
  const candidate = {
    id: 'target-leased-1',
    appId: bundleId,
    deviceName: 'slot-1',
    webSocketDebuggerUrl: `ws://127.0.0.1:${port}/inspector/debug?page=1`,
    reactNative: { logicalDeviceId: 'dev-leased' },
  };
  const validLease = {
    verifiedIsolated: true,
    simulatorUdid: leased,
    metroOrigin: listOrigin,
  };

  try {
    // 1. Foreign simulator connected to slot Metro -> rejected fatally BEFORE opening WebSocket.
    await assert.rejects(
      probeVerifiedCdpTarget({
        targets: [candidate],
        candidates: [candidate],
        listOrigin,
        bundleId,
        expectedSimulatorUdid: leased,
        relaunchLease: validLease,
        expression: 'return { verified: true };',
        deadlineMs: Date.now() + 2_000,
        assertOwnership: (opts) =>
          assertOnlyLeasedSimulatorRunningApp({
            ...opts,
            selfPid: 777,
            simctlBootedDevices: bootedDevices,
            listLaunchctl: (udid) =>
              udid === leased
                ? `4242\t0\tUIKitApplication:${bundleId}[abcd]`
                : `8888\t0\tUIKitApplication:${bundleId}[ef01]`,
            inspectMetroTcp: () => ({
              listenerPids: new Set([999]),
              clientPids: new Set([4242, 8888]),
              unknownPeers: [],
            }),
          }),
      }),
      /foreign booted simulator/u,
    );
    assert.equal(connections, 0, 'foreign simulator must be refused before opening WebSocket');

    // 2. Physical LAN peer connected to slot Metro -> rejected fatally BEFORE opening WebSocket.
    await assert.rejects(
      probeVerifiedCdpTarget({
        targets: [candidate],
        candidates: [candidate],
        listOrigin,
        bundleId,
        expectedSimulatorUdid: leased,
        relaunchLease: validLease,
        expression: 'return { verified: true };',
        deadlineMs: Date.now() + 2_000,
        assertOwnership: (opts) =>
          assertOnlyLeasedSimulatorRunningApp({
            ...opts,
            selfPid: 777,
            simctlBootedDevices: bootedDevices,
            listLaunchctl: () => `4242\t0\tUIKitApplication:${bundleId}[abcd]`,
            inspectMetroTcp: () => ({
              listenerPids: new Set([999]),
              clientPids: new Set([4242]),
              unknownPeers: ['192.168.1.50:54321'],
            }),
          }),
      }),
      /non-local or unverified peer/u,
    );
    assert.equal(connections, 0, 'LAN peer must be refused before opening WebSocket');

    // 3. Missing relaunch lease -> rejected fatally BEFORE opening WebSocket.
    await assert.rejects(
      probeVerifiedCdpTarget({
        targets: [candidate],
        candidates: [candidate],
        listOrigin,
        bundleId,
        expectedSimulatorUdid: leased,
        relaunchLease: null,
        expression: 'return { verified: true };',
        deadlineMs: Date.now() + 2_000,
      }),
      /without a verified per-device isolation lease/u,
    );
    assert.equal(connections, 0, 'missing lease must be refused before opening WebSocket');

    // 4. Target ID drift during verify-connected -> rejected fatally BEFORE opening WebSocket.
    await assert.rejects(
      probeVerifiedCdpTarget({
        targets: [candidate],
        candidates: [candidate],
        listOrigin,
        bundleId,
        expectedTargetId: 'target-other-99',
        expectedSimulatorUdid: leased,
        relaunchLease: validLease,
        expression: 'return { verified: true };',
        deadlineMs: Date.now() + 2_000,
      }),
      /changed from baseline target/u,
    );
    assert.equal(connections, 0, 'target ID drift must be refused before opening WebSocket');

    // 5. Verified isolated leased simulator -> attaches and evaluates cleanly.
    const result = await probeVerifiedCdpTarget({
      targets: [candidate],
      candidates: [candidate],
      listOrigin,
      bundleId,
      expectedTargetId: 'target-leased-1',
      expectedSimulatorUdid: leased,
      relaunchLease: validLease,
      expression: 'return { verified: true };',
      deadlineMs: Date.now() + 2_000,
      assertOwnership: (opts) =>
        assertOnlyLeasedSimulatorRunningApp({
          ...opts,
          selfPid: 777,
          simctlBootedDevices: bootedDevices,
          listLaunchctl: () => `4242\t0\tUIKitApplication:${bundleId}[abcd]`,
          inspectMetroTcp: () => ({
            listenerPids: new Set([999]),
            clientPids: new Set([4242, 777]),
            unknownPeers: [],
          }),
        }),
    });
    assert.equal(connections, 1);
    assert.deepEqual(JSON.parse(result.raw), { verified: true });
  } finally {
    await new Promise((resolve) => wss.close(resolve));
  }
});
