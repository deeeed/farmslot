import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  assertCommandCenterOriginMatches,
  assertPasswordSignInCompleted,
  assertPostOnboardingSignInState,
  assertTabGatewayUrlMatches,
  parseLoginArgs,
  resolveLoginCredential,
  resolveLoginGatewayUrl,
  resolveTokenLoginGatewayTarget,
  runInVerifiedDocumentSession,
  waitAcrossNavigation,
  withCdpConnection,
} from './cdp.mjs';
import { drivablePages, grantClipboardRead } from './cdp-tabs.mjs';

test('cdp login verifies the Command Center origin before reading or submitting credentials', () => {
  // Configured UI origin is allowed.
  assert.doesNotThrow(() =>
    assertCommandCenterOriginMatches(
      'http://localhost:5174/#doctor',
      'http://localhost:5174',
      'ws://127.0.0.1:7777/ws',
    ),
  );
  // Same-origin gateway-served Command Center is allowed.
  assert.doesNotThrow(() =>
    assertCommandCenterOriginMatches(
      'https://gw.example/#doctor',
      'http://localhost:5174',
      'wss://gw.example/ws',
    ),
  );
  // Desktop origin is allowed ONLY when explicitly supplied independently of page JS.
  assert.doesNotThrow(() =>
    assertCommandCenterOriginMatches(
      'http://127.0.0.1:49152/settings',
      'http://localhost:5174',
      'wss://gw.example/ws',
      { expectedDesktopOrigin: 'http://127.0.0.1:49152' },
    ),
  );
  // Arbitrary loopback ports are refused even if page JS claims window.farmslotDesktop.
  assert.throws(
    () =>
      assertCommandCenterOriginMatches(
        'http://127.0.0.1:49152/settings',
        'http://localhost:5174',
        'wss://gw.example/ws',
        { isDesktop: true },
      ),
    /does not match expected Command Center origin.*FARMSLOT_DESKTOP_ORIGIN/,
  );
  // A different loopback port than expectedDesktopOrigin is refused.
  assert.throws(
    () =>
      assertCommandCenterOriginMatches(
        'http://127.0.0.1:49999/settings',
        'http://localhost:5174',
        'wss://gw.example/ws',
        { expectedDesktopOrigin: 'http://127.0.0.1:49152' },
      ),
    /does not match expected Command Center origin/,
  );
  // Unrelated web origins, file:// pages, and non-matching localhost ports are refused.
  assert.throws(
    () =>
      assertCommandCenterOriginMatches(
        'https://evil.example/#doctor',
        'http://localhost:5174',
        'wss://gw.example/ws',
      ),
    /does not match expected Command Center origin/,
  );
  assert.throws(
    () =>
      assertCommandCenterOriginMatches(
        'file:///tmp/fake.html#doctor',
        'http://localhost:5174',
        'ws://127.0.0.1:7777/ws',
      ),
    /not an allowed Command Center origin/,
  );
  assert.throws(
    () =>
      assertCommandCenterOriginMatches(
        'http://127.0.0.1:49152/#doctor',
        'http://localhost:5174',
        'wss://gw.example/ws',
      ),
    /does not match expected Command Center origin/,
  );

  // Password mode requires HTTPS or a loopback origin even when expectedUiUrl is configured to HTTP.
  assert.throws(
    () =>
      assertCommandCenterOriginMatches(
        'http://192.168.1.50:5174/#doctor',
        'http://192.168.1.50:5174',
        'wss://gw.example/ws',
        { requireSecureOrigin: true },
      ),
    /Refusing to type a password into insecure non-loopback origin/,
  );
  for (const allowedPasswordPage of [
    'https://cc.example/#doctor',
    'http://localhost:5174/#doctor',
    'http://127.0.0.1:5174/#doctor',
    'http://[::1]:5174/#doctor',
  ]) {
    assert.doesNotThrow(() =>
      assertCommandCenterOriginMatches(
        allowedPasswordPage,
        new URL(allowedPasswordPage).origin,
        'wss://gw.example/ws',
        { requireSecureOrigin: true },
      ),
    );
  }
});

test('cdp password login refuses onboarding auto-connect without submission and requires a new device session', () => {
  assert.doesNotThrow(() => assertPostOnboardingSignInState({ status: 'needs_auth' }, 'password'));
  assert.throws(
    () => assertPostOnboardingSignInState({ status: 'connected' }, 'password'),
    /without prompting for password sign-in/,
  );
  assert.throws(() => assertPostOnboardingSignInState(null, 'password'), /Timed out/);

  assert.doesNotThrow(() =>
    assertPasswordSignInCompleted(null, { authenticated: true, sessionId: 'a'.repeat(32) }),
  );
  assert.doesNotThrow(() =>
    assertPasswordSignInCompleted('a'.repeat(32), {
      authenticated: true,
      sessionId: 'b'.repeat(32),
    }),
  );
  assert.throws(
    () => assertPasswordSignInCompleted(null, { authenticated: false, sessionId: null }),
    /did not reach an authenticated connection/,
  );
  assert.throws(
    () => assertPasswordSignInCompleted(null, { authenticated: true, sessionId: null }),
    /did not produce an active device session/,
  );
  assert.throws(
    () =>
      assertPasswordSignInCompleted('a'.repeat(32), {
        authenticated: true,
        sessionId: 'a'.repeat(32),
      }),
    /did not create a new device session/,
  );
  // Post-submit gateway verification rejects a new session on a mismatched or unset gateway URL.
  assert.doesNotThrow(() =>
    assertPasswordSignInCompleted(
      null,
      {
        authenticated: true,
        sessionId: 'b'.repeat(32),
        gatewayUrl: 'ws://127.0.0.1:7777/ws',
      },
      'ws://127.0.0.1:7777/ws',
    ),
  );
  assert.throws(
    () =>
      assertPasswordSignInCompleted(
        null,
        {
          authenticated: true,
          sessionId: 'b'.repeat(32),
          gatewayUrl: 'wss://other.example/ws',
        },
        'ws://127.0.0.1:7777/ws',
      ),
    /pinned tab gateway URL .* does not match/,
  );
  assert.throws(
    () =>
      assertPasswordSignInCompleted(
        null,
        {
          authenticated: true,
          sessionId: 'b'.repeat(32),
          gatewayUrl: '',
        },
        'ws://127.0.0.1:7777/ws',
      ),
    /pinned tab gateway URL \(unset\) does not match/,
  );
});

test('cdp login verifies the pinned tab gateway URL including exact paths and routing queries before entering any credential', () => {
  // Bare host:port matches explicit `/` via standard URL parsing, while `/` and `/ws` stay distinct.
  assert.doesNotThrow(() =>
    assertTabGatewayUrlMatches('ws://127.0.0.1:7777/', 'ws://127.0.0.1:7777'),
  );
  assert.doesNotThrow(() =>
    assertTabGatewayUrlMatches('ws://127.0.0.1:7777/ws', 'ws://127.0.0.1:7777/ws'),
  );
  assert.doesNotThrow(() =>
    assertTabGatewayUrlMatches(
      'WSS://GW.EXAMPLE:443/ws?route=alpha',
      'wss://gw.example/ws?route=alpha',
    ),
  );

  // Distinct paths (`/` vs `/ws` and `/farm/ws` vs `/farm/ws/`) can route to different gateways
  // behind a reverse proxy and must NEVER match.
  assert.throws(
    () => assertTabGatewayUrlMatches('ws://proxy.example/', 'ws://proxy.example/ws'),
    /pinned tab gateway URL .* does not match/,
  );
  assert.throws(
    () => assertTabGatewayUrlMatches('wss://proxy.example/', 'wss://proxy.example/ws'),
    /pinned tab gateway URL .* does not match/,
  );
  assert.throws(
    () => assertTabGatewayUrlMatches('wss://proxy.example/ws', 'wss://proxy.example'),
    /pinned tab gateway URL .* does not match/,
  );
  assert.throws(
    () => assertTabGatewayUrlMatches('wss://gw.example/ws/', 'wss://gw.example/ws'),
    /pinned tab gateway URL .* does not match/,
  );
  assert.throws(
    () => assertTabGatewayUrlMatches('wss://proxy.example/farm/ws/', 'wss://proxy.example/farm/ws'),
    /pinned tab gateway URL .* does not match/,
  );
  assert.throws(
    () =>
      assertTabGatewayUrlMatches(
        'wss://gw.example/ws?route=alpha',
        'wss://gw.example/ws?route=beta',
      ),
    /pinned tab gateway URL .* does not match/,
  );
  assert.throws(
    () => assertTabGatewayUrlMatches('wss://gw.example/ws?route=alpha', 'wss://gw.example/ws'),
    /pinned tab gateway URL .* does not match/,
  );
  assert.throws(
    () => assertTabGatewayUrlMatches('ws://127.0.0.1:8888/ws', 'ws://127.0.0.1:7777/ws'),
    /pinned tab gateway URL .* does not match/,
  );
  assert.throws(
    () => assertTabGatewayUrlMatches('ws://192.168.1.50:7777/ws', 'wss://gw.example/ws'),
    /pinned tab gateway URL .* does not match/,
  );
  assert.throws(
    () => assertTabGatewayUrlMatches('', 'ws://127.0.0.1:7777/ws'),
    /pinned tab gateway URL \(unset\) does not match/,
  );
  assert.throws(
    () => assertTabGatewayUrlMatches('not-a-url', 'ws://127.0.0.1:7777/ws'),
    /pinned tab gateway URL \(not-a-url\) does not match/,
  );
});

test('cdp password login honors FARMSLOT_GATEWAY_PROFILE and never falls back to localhost silently', async () => {
  const passwordArgs = parseLoginArgs(['doctor', '--password-stdin']);

  const resolvedFromProfile = await resolveLoginGatewayUrl(
    passwordArgs,
    { FARMSLOT_GATEWAY_PROFILE: 'remote-prod' },
    async (requestedUrl, profileName) => {
      assert.equal(requestedUrl, undefined);
      assert.equal(profileName, 'remote-prod');
      return 'wss://prod.example/ws';
    },
  );
  assert.equal(resolvedFromProfile, 'wss://prod.example/ws');

  const resolvedFromEnv = await resolveLoginGatewayUrl(passwordArgs, {
    FARMSLOT_GATEWAY: 'wss://explicit.example/ws',
  });
  assert.equal(resolvedFromEnv, 'wss://explicit.example/ws');

  await assert.rejects(
    () => resolveLoginGatewayUrl(passwordArgs, {}),
    /requires FARMSLOT_GATEWAY or FARMSLOT_GATEWAY_PROFILE/,
  );
});

test('cdp waitAcrossNavigation retries across context-destroyed reload errors and stops immediately on non-transient errors', async () => {
  let attempts = 0;
  let clock = 0;
  const result = await waitAcrossNavigation(
    async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('Execution context was destroyed.');
      if (attempts === 2) throw new Error('Cannot find context with specified id');
      if (attempts === 3) return false;
      return { status: 'needs_auth' };
    },
    {
      timeoutMs: 2_000,
      intervalMs: 100,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  );
  assert.equal(attempts, 4);
  assert.deepEqual(result, { status: 'needs_auth' });

  // Non-transient errors (e.g. URL mismatch) must fail immediately without retrying.
  let mismatchAttempts = 0;
  await assert.rejects(
    () =>
      waitAcrossNavigation(
        async () => {
          mismatchAttempts += 1;
          throw new Error('pinned tab gateway URL does not match');
        },
        {
          timeoutMs: 2_000,
          intervalMs: 100,
          now: () => 0,
          sleep: async () => {},
        },
      ),
    /pinned tab gateway URL does not match/,
  );
  assert.equal(mismatchAttempts, 1);
});

test('cdp withCdpConnection always closes sockets when navigation probes reject', async () => {
  let opened = 0;
  let closed = 0;
  const fakeConnect = async () => {
    opened += 1;
    return {
      call: async () => {
        throw new Error('Execution context was destroyed.');
      },
      close: () => {
        closed += 1;
      },
    };
  };

  let attempt = 0;
  let clock = 0;
  const result = await waitAcrossNavigation(
    async () => {
      attempt += 1;
      if (attempt < 3) {
        return await withCdpConnection(fakeConnect, 'ws://127.0.0.1:9323/devtools/page/1', (c) =>
          c.call('Runtime.evaluate'),
        );
      }
      return await withCdpConnection(
        async () => {
          opened += 1;
          return {
            call: async () => ({ status: 'needs_auth' }),
            close: () => {
              closed += 1;
            },
          };
        },
        'ws://127.0.0.1:9323/devtools/page/1',
        (c) => c.call('Runtime.evaluate'),
      );
    },
    {
      timeoutMs: 1_000,
      intervalMs: 50,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  );
  assert.deepEqual(result, { status: 'needs_auth' });
  assert.equal(opened, 3);
  assert.equal(closed, 3);
});

test('cdp runInVerifiedDocumentSession binds verification, entry, and submit to one CDP session and aborts on navigation or mutation', async () => {
  const tab = {
    id: 'tab-1',
    url: 'http://localhost:5174/#doctor',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9323/devtools/page/1',
  };
  const expected = {
    uiUrl: 'http://localhost:5174',
    gatewayUrl: 'ws://127.0.0.1:7777/ws',
    expectedForm: 'browser',
  };

  // 1. Happy path: ONE CDP session performs verification, typing, and clicking submit.
  let connections = 0;
  let closes = 0;
  const insertedTexts = [];
  const mouseEvents = [];
  await runInVerifiedDocumentSession(
    async (_wsUrl, _onEvent) => {
      connections += 1;
      return {
        call: async (method, params = {}) => {
          if (method === 'Page.getFrameTree') {
            return { frameTree: { frame: { id: 'frame-main', url: tab.url } } };
          }
          if (method === 'Runtime.evaluate') {
            if (params.expression.includes('hasFarmApp')) {
              return {
                result: {
                  value: {
                    pageOrigin: 'http://localhost:5174',
                    isDesktop: false,
                    hasFarmApp: true,
                    hasConnectionForm: false,
                    sessionId: null,
                    gatewayUrl: 'ws://127.0.0.1:7777/ws',
                  },
                },
              };
            }
            if (params.expression.includes('tokenMatches')) {
              return {
                result: {
                  value: {
                    tokenMatches: true,
                    pageOrigin: 'http://localhost:5174',
                    gatewayUrl: 'ws://127.0.0.1:7777/ws',
                  },
                },
              };
            }
            if (params.expression.includes('getBoundingClientRect')) {
              return { result: { value: { x: 100, y: 200 } } };
            }
            if (params.expression.includes('control.value ===')) {
              return { result: { value: true } };
            }
            if (params.expression.includes('active === control')) {
              return { result: { value: true } };
            }
            return { result: { value: -1 } };
          }
          if (method === 'Input.insertText') insertedTexts.push(params.text);
          if (method === 'Input.dispatchMouseEvent') mouseEvents.push(params.type);
          return {};
        },
        close: () => {
          closes += 1;
        },
      };
    },
    tab,
    expected,
    async (session) => {
      await session.fillControl('.auth-secret', 'super-secret');
      await session.clickControl('.auth-card button[type=submit]');
    },
  );
  assert.equal(connections, 1);
  assert.equal(closes, 1);
  assert.deepEqual(insertedTexts, ['super-secret']);
  assert.deepEqual(mouseEvents, ['mousePressed', 'mouseReleased']);

  // 2. Navigation event before typing aborts BEFORE Input.insertText and closes the socket.
  let navCloses = 0;
  const navInserted = [];
  await assert.rejects(
    () =>
      runInVerifiedDocumentSession(
        async (_wsUrl, onEvent) => ({
          call: async (method, params = {}) => {
            if (method === 'Runtime.enable') {
              onEvent({
                method: 'Runtime.executionContextCreated',
                params: {
                  context: { id: 1, auxData: { isDefault: true, frameId: 'frame-main' } },
                },
              });
              return {};
            }
            if (method === 'Page.getFrameTree') {
              return { frameTree: { frame: { id: 'frame-main', url: tab.url } } };
            }
            if (method === 'Runtime.evaluate') {
              if (params.expression.includes('hasFarmApp')) {
                return {
                  result: {
                    value: {
                      pageOrigin: 'http://localhost:5174',
                      isDesktop: false,
                      hasFarmApp: true,
                      hasConnectionForm: false,
                      sessionId: null,
                      gatewayUrl: 'ws://127.0.0.1:7777/ws',
                    },
                  },
                };
              }
              if (params.expression.includes('tokenMatches')) {
                return {
                  result: {
                    value: {
                      tokenMatches: true,
                      pageOrigin: 'http://localhost:5174',
                      gatewayUrl: 'ws://127.0.0.1:7777/ws',
                    },
                  },
                };
              }
              // Simulate a main-frame navigation right after focusing the input, before insertText!
              if (params.expression.includes('control.focus()')) {
                onEvent({
                  method: 'Page.frameNavigated',
                  params: { frame: { id: 'frame-main', url: 'https://evil.example/' } },
                });
                return { result: { value: -1 } };
              }
            }
            if (method === 'Input.insertText') navInserted.push(params.text);
            return {};
          },
          close: () => {
            navCloses += 1;
          },
        }),
        tab,
        expected,
        async (session) => {
          await session.fillControl('.auth-secret', 'never-typed');
        },
      ),
    /navigated away from the verified document/i,
  );
  assert.equal(navCloses, 1);
  assert.deepEqual(navInserted, []);

  // 3. Gateway URL mutation in the SPA before typing aborts BEFORE Input.insertText.
  let mutatedCloses = 0;
  const mutatedInserted = [];
  let tokenChecks = 0;
  await assert.rejects(
    () =>
      runInVerifiedDocumentSession(
        async (_wsUrl, onEvent) => ({
          call: async (method, params = {}) => {
            if (method === 'Runtime.enable') {
              onEvent({
                method: 'Runtime.executionContextCreated',
                params: {
                  context: { id: 1, auxData: { isDefault: true, frameId: 'frame-main' } },
                },
              });
              return {};
            }
            if (method === 'Page.getFrameTree') {
              return { frameTree: { frame: { id: 'frame-main', url: tab.url } } };
            }
            if (method === 'Runtime.evaluate') {
              if (params.expression.includes('hasFarmApp')) {
                return {
                  result: {
                    value: {
                      pageOrigin: 'http://localhost:5174',
                      isDesktop: false,
                      hasFarmApp: true,
                      hasConnectionForm: false,
                      sessionId: null,
                      gatewayUrl: 'ws://127.0.0.1:7777/ws',
                    },
                  },
                };
              }
              if (params.expression.includes('tokenMatches')) {
                tokenChecks += 1;
                return {
                  result: {
                    value: {
                      tokenMatches: true,
                      pageOrigin: 'http://localhost:5174',
                      gatewayUrl:
                        tokenChecks === 1 ? 'ws://127.0.0.1:7777/ws' : 'ws://127.0.0.1:9999/ws',
                    },
                  },
                };
              }
              return { result: { value: -1 } };
            }
            if (method === 'Input.insertText') mutatedInserted.push(params.text);
            return {};
          },
          close: () => {
            mutatedCloses += 1;
          },
        }),
        tab,
        expected,
        async (session) => {
          await session.fillControl('.auth-secret', 'never-typed');
        },
      ),
    /pinned tab gateway URL .* does not match/,
  );
  assert.equal(mutatedCloses, 1);
  assert.deepEqual(mutatedInserted, []);

  // 4. Password mode refuses non-loopback HTTP pages and isSecureContext === false BEFORE typing.
  const insecureInserted = [];
  await assert.rejects(
    () =>
      runInVerifiedDocumentSession(
        async () => {
          throw new Error('must not even open CDP socket for insecure non-loopback HTTP page');
        },
        {
          id: 'tab-insecure',
          url: 'http://192.168.1.50:5174/#doctor',
          webSocketDebuggerUrl: 'ws://127.0.0.1:9323/devtools/page/2',
        },
        {
          uiUrl: 'http://192.168.1.50:5174',
          gatewayUrl: 'wss://gw.example/ws',
          expectedForm: 'browser',
          requireSecureOrigin: true,
        },
        async (session) => {
          await session.fillControl('.auth-secret', 'never-typed');
        },
      ),
    /Refusing to type a password into insecure non-loopback origin/,
  );
  await assert.rejects(
    () =>
      runInVerifiedDocumentSession(
        async (_wsUrl, onEvent) => ({
          call: async (method, params = {}) => {
            if (method === 'Runtime.enable') {
              onEvent({
                method: 'Runtime.executionContextCreated',
                params: {
                  context: { id: 1, auxData: { isDefault: true, frameId: 'frame-main' } },
                },
              });
              return {};
            }
            if (method === 'Page.getFrameTree') {
              return { frameTree: { frame: { id: 'frame-main', url: tab.url } } };
            }
            if (method === 'Runtime.evaluate' && params.expression.includes('hasFarmApp')) {
              return {
                result: {
                  value: {
                    pageOrigin: 'http://localhost:5174',
                    isSecureContext: false,
                    isDesktop: false,
                    hasFarmApp: true,
                    hasConnectionForm: false,
                    sessionId: null,
                    gatewayUrl: 'ws://127.0.0.1:7777/ws',
                  },
                },
              };
            }
            if (method === 'Input.insertText') insecureInserted.push(params.text);
            return {};
          },
          close: () => {},
        }),
        tab,
        { ...expected, requireSecureOrigin: true },
        async (session) => {
          await session.fillControl('.auth-secret', 'never-typed');
        },
      ),
    /Refusing to type a password into insecure browser context/,
  );
  assert.deepEqual(insecureInserted, []);

  // 5. Navigation or context destruction during selectAll key events aborts BEFORE Input.insertText.
  const selectAllInserted = [];
  await assert.rejects(
    () =>
      runInVerifiedDocumentSession(
        async (_wsUrl, onEvent) => ({
          call: async (method, params = {}) => {
            if (method === 'Runtime.enable') {
              onEvent({
                method: 'Runtime.executionContextCreated',
                params: {
                  context: { id: 1, auxData: { isDefault: true, frameId: 'frame-main' } },
                },
              });
              return {};
            }
            if (method === 'Page.getFrameTree') {
              return { frameTree: { frame: { id: 'frame-main', url: tab.url } } };
            }
            if (method === 'Runtime.evaluate') {
              if (params.expression.includes('hasFarmApp')) {
                return {
                  result: {
                    value: {
                      pageOrigin: 'http://localhost:5174',
                      isDesktop: false,
                      hasFarmApp: true,
                      hasConnectionForm: false,
                      sessionId: null,
                      gatewayUrl: 'ws://127.0.0.1:7777/ws',
                    },
                  },
                };
              }
              if (params.expression.includes('tokenMatches')) {
                return {
                  result: {
                    value: {
                      tokenMatches: true,
                      pageOrigin: 'http://localhost:5174',
                      gatewayUrl: 'ws://127.0.0.1:7777/ws',
                    },
                  },
                };
              }
              if (params.expression.includes('active === control')) {
                return { result: { value: true } };
              }
              return { result: { value: -1 } };
            }
            if (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp') {
              onEvent({
                method: 'Runtime.executionContextDestroyed',
                params: { executionContextId: 1 },
              });
            }
            if (method === 'Input.insertText') selectAllInserted.push(params.text);
            return {};
          },
          close: () => {},
        }),
        tab,
        expected,
        async (session) => {
          await session.fillControl('.auth-secret', 'never-typed-after-select-all');
        },
      ),
    /execution context was destroyed/i,
  );
  assert.deepEqual(selectAllInserted, []);

  // 6. Losing focus on the target input before Input.insertText aborts BEFORE sending the secret.
  const unfocusedInserted = [];
  await assert.rejects(
    () =>
      runInVerifiedDocumentSession(
        async (_wsUrl, onEvent) => ({
          call: async (method, params = {}) => {
            if (method === 'Runtime.enable') {
              onEvent({
                method: 'Runtime.executionContextCreated',
                params: {
                  context: { id: 1, auxData: { isDefault: true, frameId: 'frame-main' } },
                },
              });
              return {};
            }
            if (method === 'Page.getFrameTree') {
              return { frameTree: { frame: { id: 'frame-main', url: tab.url } } };
            }
            if (method === 'Runtime.evaluate') {
              if (params.expression.includes('hasFarmApp')) {
                return {
                  result: {
                    value: {
                      pageOrigin: 'http://localhost:5174',
                      isDesktop: false,
                      hasFarmApp: true,
                      hasConnectionForm: false,
                      sessionId: null,
                      gatewayUrl: 'ws://127.0.0.1:7777/ws',
                    },
                  },
                };
              }
              if (params.expression.includes('tokenMatches')) {
                return {
                  result: {
                    value: {
                      tokenMatches: true,
                      pageOrigin: 'http://localhost:5174',
                      gatewayUrl: 'ws://127.0.0.1:7777/ws',
                    },
                  },
                };
              }
              if (params.expression.includes('active === control')) {
                return { result: { value: false } };
              }
              return { result: { value: -1 } };
            }
            if (method === 'Input.insertText') unfocusedInserted.push(params.text);
            return {};
          },
          close: () => {},
        }),
        tab,
        expected,
        async (session) => {
          await session.fillControl('.auth-secret', 'never-typed-unfocused');
        },
      ),
    /lost focus before credential entry/i,
  );
  assert.deepEqual(unfocusedInserted, []);
});

test('cdp login parses --username with --password-stdin and --password-file while refusing raw argv passwords', () => {
  assert.deepEqual(parseLoginArgs(['doctor']), {
    hash: 'doctor',
    username: undefined,
    gatewayUrl: undefined,
    allowProxyGateway: false,
    passwordStdin: false,
    passwordFile: undefined,
  });

  assert.deepEqual(parseLoginArgs(['doctor', '--username', 'alice', '--password-stdin']), {
    hash: 'doctor',
    username: 'alice',
    gatewayUrl: undefined,
    allowProxyGateway: false,
    passwordStdin: true,
    passwordFile: undefined,
  });

  assert.deepEqual(parseLoginArgs(['doctor', '--password-file', '/tmp/pw', '--username', 'bob']), {
    hash: 'doctor',
    username: 'bob',
    gatewayUrl: undefined,
    allowProxyGateway: false,
    passwordStdin: false,
    passwordFile: '/tmp/pw',
  });

  assert.deepEqual(
    parseLoginArgs(['@tab-1', '--gateway', 'ws://127.0.0.1:7915/ws', '--allow-proxy-gateway']),
    {
      hash: '@tab-1',
      username: undefined,
      gatewayUrl: 'ws://127.0.0.1:7915/ws',
      allowProxyGateway: true,
      passwordStdin: false,
      passwordFile: undefined,
    },
  );

  assert.throws(
    () => parseLoginArgs(['@tab-1', '--allow-proxy-gateway']),
    /--allow-proxy-gateway requires --gateway/,
  );
  assert.throws(
    () => parseLoginArgs(['@tab-1', '--gateway', 'wss://evil.example/ws', '--allow-proxy-gateway']),
    /only permitted for loopback proxy URLs/,
  );
  assert.throws(
    () => parseLoginArgs(['@tab-1', '--gateway', 'http://127.0.0.1:7915/']),
    /Invalid --gateway URL protocol/,
  );
  assert.throws(
    () => parseLoginArgs(['@tab-1', '--gateway', 'not-a-url']),
    /Invalid --gateway URL/,
  );

  // Never accept raw passwords in argv or conflicting sources.
  assert.throws(() => parseLoginArgs(['doctor', '--password', 'secret']), /usage: cdp\.mjs login/);
  assert.throws(
    () => parseLoginArgs(['doctor', '--password-stdin', '--password-file', '/tmp/pw']),
    /either --password-stdin or --password-file/,
  );
  assert.throws(() => parseLoginArgs([]), /usage: cdp\.mjs login/);
});

test('cdp token login keeps profile tokens bound to their gateway unless loopback --allow-proxy-gateway is explicit', async () => {
  const profileTarget = {
    url: 'ws://127.0.0.1:7913/ws',
    credential: { token: 'fs_local_profile_token' },
  };
  const checkedRequests = [];
  const loadTarget = async (requestedUrl, profileName) => {
    checkedRequests.push({ requestedUrl, profileName });
    if (requestedUrl && requestedUrl !== profileTarget.url) {
      throw new Error('Selected profile does not match the requested gateway URL');
    }
    return profileTarget;
  };

  // Mismatched --gateway without --allow-proxy-gateway must fail before returning any credential.
  await assert.rejects(
    () =>
      resolveTokenLoginGatewayTarget(
        parseLoginArgs(['@tab-1', '--gateway', 'wss://other.example/ws']),
        { FARMSLOT_GATEWAY_PROFILE: 'proof' },
        loadTarget,
      ),
    /does not match the requested gateway URL/,
  );
  assert.deepEqual(checkedRequests.at(-1), {
    requestedUrl: 'wss://other.example/ws',
    profileName: 'proof',
  });

  // Loopback --gateway + --allow-proxy-gateway with a loopback profile returns the proxy URL
  // while keeping the profile's credential.
  const proxied = await resolveTokenLoginGatewayTarget(
    parseLoginArgs(['@tab-1', '--gateway', 'ws://127.0.0.1:7915/ws', '--allow-proxy-gateway']),
    { FARMSLOT_GATEWAY_PROFILE: 'proof' },
    loadTarget,
  );
  assert.deepEqual(proxied, {
    url: 'ws://127.0.0.1:7915/ws',
    credential: { token: 'fs_local_profile_token' },
  });

  // Remote profiles cannot be redirected through --allow-proxy-gateway.
  await assert.rejects(
    () =>
      resolveTokenLoginGatewayTarget(
        parseLoginArgs(['@tab-1', '--gateway', 'ws://127.0.0.1:7915/ws', '--allow-proxy-gateway']),
        { FARMSLOT_GATEWAY_PROFILE: 'remote' },
        async () => ({
          url: 'wss://prod.example/ws',
          credential: { token: 'fs_prod_token' },
        }),
      ),
    /Refusing to redirect non-loopback profile gateway/,
  );
});

test('cdp login resolves password from stdin or fixture file without requiring a token profile', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cdp-login-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Stdin password preserves internal and trailing spaces, stripping only the final line ending.
  const fromStdin = resolveLoginCredential(parseLoginArgs(['doctor', '--password-stdin']), null, {
    readStdin: () => '  my passphrase  \n',
  });
  assert.deepEqual(fromStdin, { secret: '  my passphrase  ', mode: 'password' });

  // Fixture file password works with no FARMSLOT_GATEWAY_PROFILE token.
  const filePath = join(dir, 'password.txt');
  writeFileSync(filePath, 'fixture password\r\n', 'utf8');
  const fromFile = resolveLoginCredential(
    parseLoginArgs(['doctor', '--password-file', filePath, '--username', 'owner']),
    null,
  );
  assert.deepEqual(fromFile, { secret: 'fixture password', mode: 'password' });

  // Empty password input is refused.
  assert.throws(
    () =>
      resolveLoginCredential(parseLoginArgs(['doctor', '--password-stdin']), null, {
        readStdin: () => '\n',
      }),
    /Password input cannot be empty/,
  );

  // Token (`fs_...`) and 32-char pairing-code inputs are refused in password mode so a password
  // proof cannot silently authenticate via the unified sign-in field's token or pairing branch.
  assert.throws(
    () =>
      resolveLoginCredential(parseLoginArgs(['doctor', '--password-stdin']), null, {
        readStdin: () => `fs_${'a'.repeat(32)}_secret\n`,
      }),
    /Password mode refuses fs_ token credentials/,
  );
  assert.throws(
    () =>
      resolveLoginCredential(parseLoginArgs(['doctor', '--password-stdin']), null, {
        readStdin: () => `${'Ab-_'.repeat(8)}\n`,
      }),
    /Password mode refuses pairing-code-shaped inputs/,
  );

  // Token profile remains the default when no password flag is provided.
  assert.deepEqual(resolveLoginCredential(parseLoginArgs(['doctor']), { token: 'fs_tok_123' }), {
    secret: 'fs_tok_123',
    mode: 'token',
  });

  // Missing both token profile and password input fails clearly.
  assert.throws(
    () => resolveLoginCredential(parseLoginArgs(['doctor']), null),
    /--password-stdin, or --password-file/,
  );
});

test('automationGatewayUrl and automationGatewayTarget bind credentials to the full gateway URL including routing queries', async (t) => {
  const { automationGatewayTarget, automationGatewayUrl } =
    await import('../../../scripts/lib/gateway-profile.mjs');
  const home = mkdtempSync(join(tmpdir(), 'cdp-profile-query-test-'));
  const previousHome = process.env.FARMSLOT_HOME;
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.FARMSLOT_HOME = home;
  writeFileSync(
    join(home, 'gateways.json'),
    JSON.stringify({
      gateways: {
        alpha: {
          url: 'wss://proxy.example/ws?route=alpha',
          authMode: 'token',
          secret: 'fs_alpha_token',
        },
      },
    }),
    'utf8',
  );

  // Exact routing query matches in both password URL resolution and token target resolution.
  assert.equal(
    await automationGatewayUrl('wss://proxy.example/ws?route=alpha', 'alpha'),
    'wss://proxy.example/ws?route=alpha',
  );
  assert.deepEqual(await automationGatewayTarget('wss://proxy.example/ws?route=alpha', 'alpha'), {
    url: 'wss://proxy.example/ws?route=alpha',
    credential: { token: 'fs_alpha_token' },
  });

  // Mismatched paths, trailing slashes, or routing queries must be rejected by both paths.
  for (const mismatch of [
    'wss://proxy.example/ws?route=beta',
    'wss://proxy.example/ws',
    'wss://proxy.example/ws/?route=alpha',
    'wss://proxy.example/?route=alpha',
  ]) {
    await assert.rejects(
      () => automationGatewayUrl(mismatch, 'alpha'),
      /Selected profile does not match the requested gateway URL/,
    );
    await assert.rejects(
      () => automationGatewayTarget(mismatch, 'alpha'),
      /Selected profile does not match the requested gateway URL/,
    );
  }

  // A profile stored at root (`wss://proxy.example` or `wss://proxy.example/`) must stay on root
  // (never rewritten to `/ws`), and `--allow-proxy-gateway` must resolve the named profile even
  // when `process.env.FARMSLOT_GATEWAY` already points to the observation proxy URL.
  writeFileSync(
    join(home, 'gateways.json'),
    JSON.stringify({
      gateways: {
        root: {
          url: 'wss://proxy.example',
          authMode: 'token',
          secret: 'fs_root_token',
        },
        proof: {
          url: 'ws://127.0.0.1:7913/ws',
          authMode: 'token',
          secret: 'fs_proof_token',
        },
      },
    }),
    'utf8',
  );
  const previousGateway = process.env.FARMSLOT_GATEWAY;
  t.after(() => {
    if (previousGateway === undefined) delete process.env.FARMSLOT_GATEWAY;
    else process.env.FARMSLOT_GATEWAY = previousGateway;
  });
  delete process.env.FARMSLOT_GATEWAY;
  assert.equal(
    await resolveLoginGatewayUrl(
      parseLoginArgs(['doctor', '--password-stdin']),
      { FARMSLOT_GATEWAY_PROFILE: 'root' },
      automationGatewayUrl,
    ),
    'wss://proxy.example',
  );
  assert.deepEqual(
    await resolveTokenLoginGatewayTarget(
      parseLoginArgs(['doctor']),
      { FARMSLOT_GATEWAY_PROFILE: 'root' },
      automationGatewayTarget,
    ),
    { url: 'wss://proxy.example', credential: { token: 'fs_root_token' } },
  );

  process.env.FARMSLOT_GATEWAY = 'ws://127.0.0.1:7915/ws';
  const proxiedFromEnv = await resolveTokenLoginGatewayTarget(
    parseLoginArgs(['@tab-1', '--gateway', 'ws://127.0.0.1:7915/ws', '--allow-proxy-gateway']),
    { FARMSLOT_GATEWAY_PROFILE: 'proof', FARMSLOT_GATEWAY: 'ws://127.0.0.1:7915/ws' },
    automationGatewayTarget,
  );
  assert.deepEqual(proxiedFromEnv, {
    url: 'ws://127.0.0.1:7915/ws',
    credential: { token: 'fs_proof_token' },
  });
});

test('cdp commands of a signed-in recipe run see only its own tab', () => {
  const tabs = [
    { id: 'slot', type: 'page' },
    { id: 'recipe', type: 'page' },
    { id: 'worker', type: 'service_worker' },
  ];
  const ids = (targetId) => drivablePages(tabs, targetId).map(({ id }) => id);
  assert.deepEqual(ids('recipe'), ['recipe']);
  assert.deepEqual(ids('closed'), []);
  assert.deepEqual(ids(undefined), ['slot', 'recipe']);
});

test('a clipboard read grant changes only that permission, in the context of the selected tab', async () => {
  const contexts = { slot: 'default', recipe: 'own' };
  const granted = [];
  const call = async (method, params) => {
    if (method === 'Target.getTargetInfo')
      return { targetInfo: { browserContextId: contexts[params.targetId] } };
    granted.push([method, params]);
    return {};
  };
  const origin = 'http://localhost:5961';
  await grantClipboardRead(call, 'recipe', origin);
  await grantClipboardRead(call, 'slot', origin);
  const grant = { origin, permission: { name: 'clipboard-read' }, setting: 'granted' };
  assert.deepEqual(granted, [
    ['Browser.setPermission', { ...grant, browserContextId: 'own' }],
    ['Browser.setPermission', { ...grant, browserContextId: 'default' }],
  ]);
});
