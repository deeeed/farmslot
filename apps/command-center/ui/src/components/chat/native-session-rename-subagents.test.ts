import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { Methods, type NativeSessionInfo } from '@farmslot/protocol';

import type { NativeSessionViewState } from './native-session-view/native-session-view-state.js';

if (typeof globalThis.location === 'undefined') {
  Object.defineProperty(globalThis, 'location', {
    value: {
      hash: '',
      origin: 'http://localhost:7777',
      href: 'http://localhost:7777/',
      pathname: '/',
    },
    configurable: true,
  });
}

mock.module('../../gateway-client.js', { namedExports: { gateway: {} } });

const { cancelSessionRename, saveSessionRename, startSessionRename } =
  await import('./native-session-view/native-session-view-action-effects.js');
const { createNativeSession } =
  await import('./native-session-view/native-session-view-session-effects.js');

function makeSession(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: 'sess-1',
    generation: 'g1',
    hostPid: 1,
    runner: 'claude',
    nativeSessionId: 'native-1',
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    accountContextId: 'acct-1',
    cwd: '/repo',
    executable: 'claude',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
    ...overrides,
  };
}

test('createNativeSession passes trimmed sessionName and omits blank sessionName', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const makeHost = (sessionName: string) =>
    ({
      busy: false,
      fixedTarget: false,
      worker: undefined,
      connected: true,
      fixture: {},
      catalogCurrent: true,
      profileReady: true,
      profile: undefined,
      profileNodeId: 'local',
      executionNodeId: 'local',
      runner: 'claude',
      model: 'claude-sonnet-4-6',
      mode: 'default',
      approvalMode: 'ask',
      cwd: '/repo',
      prompt: 'Inspect images',
      sessionName,
      newSessionAttachments: [],
      storageScope: 'scope-1',
      revision: 1,
      isConnected: true,
      catalog: {
        executionNodes: [{ executionNodeId: 'local', label: 'Local' }],
        runners: [
          {
            runner: 'claude',
            models: ['claude-sonnet-4-6'],
            defaultModel: 'claude-sonnet-4-6',
            modes: ['default'],
          },
        ],
        contexts: [{ cwd: '/repo', label: 'repo', executionNodeId: 'local' }],
      },
      executionPicker: { toSelection: () => ({ effort: null }) },
      api: {
        request: async (method: string, params: Record<string, unknown>) => {
          calls.push({ method, params });
          return {
            session: makeSession(typeof params.name === 'string' ? { name: params.name } : {}),
          };
        },
      },
      key: (s: string) => s,
      sessionKey: (s: string) => s,
      selectRouted() {},
      select() {},
      deliver: async () => undefined,
      refreshSessions: async () => undefined,
    }) as unknown as NativeSessionViewState;

  const namedHost = makeHost('  ux6-dogfood  ');
  await createNativeSession(namedHost);
  assert.equal(calls[0]?.method, Methods.NATIVE_SESSION_CREATE);
  assert.equal(calls[0]?.params.name, 'ux6-dogfood');
  assert.equal(namedHost.sessionName, '');

  const blankHost = makeHost('   ');
  await createNativeSession(blankHost);
  assert.equal(calls[1]?.method, Methods.NATIVE_SESSION_CREATE);
  assert.equal('name' in (calls[1]?.params ?? {}), false);
});

test('inline session rename sends native.session.rename, clears with null, and surfaces collision errors', async () => {
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  let nextError: Error | undefined;
  const initial = makeSession({ name: 'old-name' });
  const host = {
    session: initial,
    sessions: [initial],
    historyObservation: { status: 'ready', data: { session: initial } },
    worker: undefined,
    fixedTarget: false,
    revision: 1,
    renameOpen: false,
    renameDraft: '',
    renameSaving: false,
    renameError: '',
    api: {
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (nextError) throw nextError;
        const nextName = typeof params.name === 'string' ? params.name : undefined;
        return {
          session: makeSession(nextName ? { name: nextName } : {}),
        };
      },
    },
    refreshSessions: async () => undefined,
  } as unknown as NativeSessionViewState;

  startSessionRename(host);
  assert.equal(host.renameOpen, true);
  assert.equal(host.renameDraft, 'old-name');

  host.renameDraft = '  release-lead  ';
  await saveSessionRename(host);
  assert.equal(requests[0]?.method, Methods.NATIVE_SESSION_RENAME);
  assert.deepEqual(requests[0]?.params, {
    sessionId: 'sess-1',
    executionNodeId: 'local',
    name: 'release-lead',
  });
  assert.equal(host.session?.name, 'release-lead');
  assert.equal(host.sessions[0]?.name, 'release-lead');
  assert.equal(host.renameOpen, false);

  // Clearing with blank sends name: null
  startSessionRename(host);
  host.renameDraft = '   ';
  await saveSessionRename(host);
  assert.deepEqual(requests[1]?.params, {
    sessionId: 'sess-1',
    executionNodeId: 'local',
    name: null,
  });
  assert.equal(host.session?.name, undefined);

  // Collision error stays in edit mode and displays error inline
  startSessionRename(host);
  host.renameDraft = 'sparks';
  nextError = new Error('Session name "sparks" is already in use by active session s2 on macpro');
  await saveSessionRename(host);
  assert.equal(host.renameOpen, true);
  assert.match(host.renameError, /already in use/);

  cancelSessionRename(host);
  assert.equal(host.renameOpen, false);
  assert.equal(host.renameError, '');
});
