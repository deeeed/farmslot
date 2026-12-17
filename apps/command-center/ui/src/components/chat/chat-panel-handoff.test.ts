import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { litBindings, litText } from '../../testing/lit-text.js';

let scope = 'scope-a';
const gateway = {
  connectionState: 'connected',
  authenticatedConnection: { capabilities: { conversationStreaming: 1 as number | undefined } },
};
mock.module('./copilot-ops-dock.js', { namedExports: {} });
mock.module('./native-session-view.js', { namedExports: {} });
mock.module('./chat-message.js', { namedExports: {} });
mock.module('../shared/review-dispatch-picker.js', { namedExports: {} });
mock.module('./native-session-observation.js', {
  namedExports: { observeNativeArchiveResource: () => () => undefined },
});
mock.module('../../gateway-client.js', {
  namedExports: { gateway },
});
mock.module('../../resource-cache.js', {
  namedExports: {
    getResourceCache: () => undefined,
    getResourceWorkspaceKey: () => scope,
    getResourceWorkspaceAccess: () => 'farm',
    subscribeResourceCache: () => () => undefined,
  },
});
mock.module('../../utils/url-state.js', {
  namedExports: {
    hashParams: () => new URLSearchParams('copilotTarget=agent'),
    navigateHash: () => undefined,
    buildHash: () => '#copilot',
    hashRoute: () => 'copilot',
  },
});

const { ChatPanel } = await import('./chat-panel.js');

test('a cold target switch retains its exact unsent draft until the destination mounts', async () => {
  const panel = new ChatPanel();
  const draft = 'Keep the complete unsent instruction';
  let child: object | null = { takeUnsentDraft: () => draft };
  Object.defineProperty(panel, 'querySelector', { value: () => child });
  Reflect.set(panel, 'targetChoice', 'agent');
  await Reflect.get(panel, 'chooseTarget').call(panel, 'copilot');
  child = null;
  await Reflect.get(panel, 'deliverHandoff').call(panel);
  assert.equal(Reflect.get(panel, 'pendingHandoff')?.text, draft);
  let prepared = '',
    sends = 0;
  child = {
    isConnected: true,
    updateComplete: Promise.resolve(true),
    prepareUnsentDraft: (text: string) => {
      prepared = text;
    },
    submitPrompt: async () => {
      sends++;
    },
  };
  await Reflect.get(panel, 'deliverHandoff').call(panel);
  assert.equal(prepared, draft);
  assert.equal(sends, 0);
  assert.equal(Reflect.get(panel, 'pendingHandoff'), undefined);
});

test('a pending draft cannot cross an account change while its destination loads', async () => {
  const panel = new ChatPanel();
  const prepared: string[] = [];
  Object.defineProperty(panel, 'querySelector', {
    value: () => ({
      isConnected: true,
      updateComplete: Promise.resolve(true),
      prepareUnsentDraft: (text: string) => prepared.push(text),
    }),
  });
  Reflect.set(panel, 'pendingHandoff', {
    scope,
    target: 'copilot',
    text: 'Private draft',
    submit: false,
  });
  scope = 'scope-b';
  try {
    await Reflect.get(panel, 'deliverHandoff').call(panel);
    assert.deepEqual(prepared, []);
    assert.equal(Reflect.get(panel, 'pendingHandoff'), undefined);
  } finally {
    scope = 'scope-a';
  }
});

test('an explicit submit waits for current conversation authority and is delivered once', async () => {
  const panel = new ChatPanel();
  let ready = false,
    sends = 0;
  Object.defineProperty(panel, 'runtimeQuery', { value: { ready: true } });
  Object.defineProperty(panel, 'querySelector', {
    value: () => ({
      isConnected: true,
      updateComplete: Promise.resolve(true),
      get canSubmitPrompt() {
        return ready;
      },
      submitPrompt: async () => {
        sends++;
      },
    }),
  });
  await panel.submitPrompt('Diagnose this run');
  await Reflect.get(panel, 'deliverHandoff').call(panel);
  assert.equal(sends, 0);
  assert.equal(Reflect.get(panel, 'pendingHandoff')?.text, 'Diagnose this run');
  ready = true;
  await Reflect.get(panel, 'deliverHandoff').call(panel);
  await Reflect.get(panel, 'deliverHandoff').call(panel);
  assert.equal(sends, 1);
});

test('settings keep drafts and action availability during a superseded background read', () => {
  const panel = new ChatPanel();
  const query = Reflect.get(panel, 'runtimeQuery');
  const session = {
    runner: 'codex',
    model: 'gpt-6.1-sol',
    effort: 'low',
    autostart: false,
    status: 'stopped',
  };
  const current = { status: 'ready', data: { session } };
  query.onChange(current);
  const picker = Reflect.get(panel, 'picker');
  picker.setSequence([{ runner: 'codex', model: 'gpt-6-luna', effort: 'low', mode: 'cold' }]);
  Reflect.set(panel, 'configurationDirty', true);
  Reflect.set(panel, 'autostart', true);
  query.state = {
    ...current,
    status: 'stale',
    error: { code: 'RESOURCE_OBSERVATION_CHANGED', message: 'Workspace changed during read' },
  };
  Object.defineProperty(query, 'actable', { value: true });
  query.onChange(query.state);
  assert.equal(picker.selection.model, 'gpt-6-luna');
  assert.equal(Reflect.get(panel, 'autostart'), true);
  assert.doesNotMatch(litText(panel.render()), /Workspace changed during read/);
  Reflect.set(panel, 'settings', true);
  assert(litBindings(panel.render(), '?disabled=').every((disabled) => disabled === false));
});

test('an older gateway has a stable update notice and cannot launch or change the native copilot', () => {
  const panel = new ChatPanel();
  Reflect.set(panel, 'settings', true);
  const query = Reflect.get(panel, 'runtimeQuery');
  Object.defineProperty(query, 'actable', { value: true });
  query.state = {
    status: 'stale',
    error: {
      code: 'RESOURCE_OBSERVATION_UNAVAILABLE',
      message: 'Workspace source or identity changed during the read',
    },
  };
  gateway.authenticatedConnection.capabilities.conversationStreaming = undefined;
  try {
    const rendered = panel.render();
    assert.match(litText(rendered), /gateway update/i);
    assert.doesNotMatch(litText(rendered), /Workspace source or identity changed during the read/);
    assert(
      litBindings(rendered, '?disabled=')
        .slice(1)
        .every((disabled) => disabled === true),
    );
    assert.match(litText(rendered), /Saved conversations/);
  } finally {
    gateway.authenticatedConnection.capabilities.conversationStreaming = 1;
  }
});

test('action preflight waits for a fresh settings read before capturing its owner', async () => {
  const panel = new ChatPanel();
  let checked = false;
  const query = Reflect.get(panel, 'runtimeQuery');
  query.requireFresh = async () => {
    checked = true;
  };
  const owns = await Reflect.get(panel, 'ownerGuard').call(panel);
  assert.equal(checked, true);
  assert.equal(owns(), true);
  scope = 'replacement-scope';
  try {
    assert.equal(owns(), false);
  } finally {
    scope = 'scope-a';
  }
});

test('unchanged runtime refreshes preserve the runner picker row identity', () => {
  const panel = new ChatPanel();
  const query = Reflect.get(panel, 'runtimeQuery');
  const session = {
    runner: 'codex',
    model: 'gpt-6.1-sol',
    effort: 'low',
    autostart: false,
    status: 'stopped',
  };
  query.onChange({ status: 'ready', data: { session } });
  const picker = Reflect.get(panel, 'picker');
  const row = picker.rows[0].id;
  query.onChange({ status: 'stale', data: { session: { ...session } } });
  assert.equal(picker.rows[0].id, row);
});

test('a persistent reconnecting runtime keeps its actual failure reason visible', () => {
  const panel = new ChatPanel();
  Reflect.set(panel, 'runtime', {
    status: 'reconnecting',
    terminalReason: 'Native execution owner changed',
  });
  assert.match(litText(panel.render()), /Native execution owner changed/);
});

test('dangerous confirmation preflights a stale read without changing the displayed fingerprint', async () => {
  const panel = new ChatPanel();
  const query = Reflect.get(panel, 'runtimeQuery');
  const binding = {
    fingerprint: 'displayed-fingerprint',
    typedPhrase: 'ENABLE DANGEROUS CO-PILOT',
    warning: 'Existing safety warning',
    checkout: '/owned',
    branch: 'feature',
    head: 'a',
    dirtyFileCount: 0,
    runner: 'codex',
    model: 'gpt-6.1-sol',
    safetyTier: 'dangerous',
  };
  Reflect.set(panel, 'runtime', { status: 'stopped', dangerousLaunch: binding });
  Reflect.set(panel, 'dangerous', true);
  Reflect.set(panel, 'phrase', binding.typedPhrase);
  query.state = { status: 'stale', data: { session: { dangerousLaunch: binding } } };
  query.requireReady = () => {
    throw new Error('stale read must preflight');
  };
  let fresh = false;
  query.requireFresh = async () => {
    fresh = true;
    Reflect.set(panel, 'runtime', {
      status: 'stopped',
      dangerousLaunch: { ...binding, fingerprint: 'unseen-new-fingerprint' },
    });
  };
  let fingerprint: string | undefined;
  Reflect.set(panel, 'start', async (params: { confirmation: { fingerprint: string } }) => {
    assert.equal(fresh, true);
    fingerprint = params.confirmation.fingerprint;
  });
  const confirm = litBindings(panel.render(), '@click=').at(-1);
  assert(typeof confirm === 'function');
  await confirm();
  assert.equal(fingerprint, binding.fingerprint);
});

test('ops dock Ask prepares an unsent draft and never auto-submits into Co-Pilot', async () => {
  const panel = new ChatPanel();
  let prepared = '';
  let submits = 0;
  Object.defineProperty(panel, 'querySelector', {
    value: () => ({
      isConnected: true,
      updateComplete: Promise.resolve(true),
      canSubmitPrompt: true,
      prepareUnsentDraft: (text: string) => {
        prepared = text;
      },
      submitPrompt: async () => {
        submits += 1;
      },
    }),
  });
  let stopped = false;
  const event = {
    detail: { prompt: 'Inspect blocked run-42 before deciding.' },
    stopPropagation: () => {
      stopped = true;
    },
  };
  Reflect.get(panel, 'handleOpsDraftRequest').call(panel, event);
  await Reflect.get(panel, 'deliverHandoff').call(panel);
  assert.equal(stopped, true);
  assert.equal(prepared, 'Inspect blocked run-42 before deciding.');
  assert.equal(submits, 0);
});

test('ChatPanel.ensureSession omits safetyTier on cold start and routes resume requests to mode resume', async () => {
  const panel = new ChatPanel();
  const query = Reflect.get(panel, 'runtimeQuery');
  query.requireFresh = async () => undefined;
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const fakeNative = { id: 'copilot-c8c9669e', executionNodeId: 'local', state: 'idle' };
  Object.assign(gateway, {
    request: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      return { session: { status: 'running' }, nativeSession: fakeNative };
    },
  });
  const ensureSession = Reflect.get(panel, 'ensureSession') as (options?: {
    resume?: Record<string, unknown>;
  }) => Promise<unknown>;
  await ensureSession();
  await ensureSession({ resume: { id: 'copilot-c8c9669e', nativeSessionId: 'thread-1' } });
  assert.deepEqual(calls, [
    { method: 'copilot.start', params: {} },
    { method: 'copilot.start', params: { mode: 'resume' } },
  ]);
});

function findButtonClick(value: unknown, testId: string): (() => Promise<void> | void) | undefined {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findButtonClick(entry, testId);
      if (found) return found;
    }
    return undefined;
  }
  if (!value || typeof value !== 'object' || !('strings' in value) || !('values' in value)) {
    return undefined;
  }
  const tpl = value as { strings: readonly string[]; values: readonly unknown[] };
  for (let i = 0; i < tpl.strings.length; i += 1) {
    if (tpl.strings[i].includes(`data-testid="${testId}"`)) {
      for (let j = i; j < tpl.values.length; j += 1) {
        if (tpl.strings[j].trimEnd().endsWith('@click=')) {
          return tpl.values[j] as () => Promise<void> | void;
        }
        if (j > i && tpl.strings[j].includes('</button>')) break;
      }
    }
  }
  for (const nested of tpl.values) {
    const found = findButtonClick(nested, testId);
    if (found) return found;
  }
  return undefined;
}

test('ChatPanel header Start Co-Pilot omits safetyTier, Settings Start sandboxed sends sandboxed, and New session triggers rotate', async () => {
  const panel = new ChatPanel();
  panel.open = true;
  const query = Reflect.get(panel, 'runtimeQuery');
  query.requireFresh = async () => undefined;
  query.retry = async () => undefined;
  Object.defineProperty(query, 'actable', { value: true, configurable: true });
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  Object.assign(gateway, {
    request: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === 'copilot.start' && params.mode === 'rotate' && calls.length > 3) {
        throw new Error('Cannot rotate Co-Pilot while a turn is active');
      }
      return {
        session: {
          status: 'running',
          runner: 'codex',
          model: 'gpt-6-astra',
          nativeSession: { sessionId: 'sess-next', executionNodeId: 'local' },
        },
      };
    },
  });

  // Stopped with existing nativeSession: renders Start Co-Pilot, Settings Start sandboxed, and New session
  Reflect.set(panel, 'settings', true);
  Reflect.set(panel, 'runtime', {
    status: 'stopped',
    runner: 'codex',
    model: 'gpt-6-astra',
    nativeSession: { sessionId: 'sess-prev', executionNodeId: 'local' },
  });
  const picker = Reflect.get(panel, 'picker');
  picker.setSequence([{ runner: 'codex', model: 'gpt-6-astra', effort: null, mode: 'cold' }]);

  const restartClick = findButtonClick(panel.render(), 'copilot-restart');
  assert.equal(typeof restartClick, 'function');
  restartClick!();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(calls.at(-1), { method: 'copilot.start', params: {} });

  // Reset to stopped and click Settings' explicit Start sandboxed button
  Reflect.set(panel, 'runtime', {
    status: 'stopped',
    runner: 'codex',
    model: 'gpt-6-astra',
    nativeSession: { sessionId: 'sess-prev', executionNodeId: 'local' },
  });
  const sandboxClick = findButtonClick(panel.render(), 'copilot-start');
  assert.equal(typeof sandboxClick, 'function');
  await sandboxClick!();
  assert.deepEqual(calls.at(-1), {
    method: 'copilot.start',
    params: { safetyTier: 'sandboxed' },
  });

  // Active session: click New session -> rotates cleanly, then surfaces busy errors in notice
  const newSessionClick = findButtonClick(panel.render(), 'copilot-new-session');
  assert.equal(typeof newSessionClick, 'function');
  newSessionClick!();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(calls.at(-1), {
    method: 'copilot.start',
    params: { mode: 'rotate', reason: 'operator-requested' },
  });

  await panel.rotateSession();
  assert.equal(Reflect.get(panel, 'error'), 'Cannot rotate Co-Pilot while a turn is active');
});
