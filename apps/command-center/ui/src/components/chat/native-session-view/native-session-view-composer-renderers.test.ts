import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { nothing } from 'lit';

import type { NativeCommandReceipt, NativeSessionInfo } from '@farmslot/protocol';

import { litBindings, litText } from '../../../testing/lit-text.js';
import { resolveCommandCenterComposerState } from '../native-composer-actions.js';

import type { NativeSessionViewState } from './native-session-view-state.js';

const stored = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  },
});

mock.module('../../../gateway-client.js', {
  namedExports: { gateway: { request: async () => ({}) } },
});
mock.module('../../../state.js', {
  namedExports: {
    getState: () => ({ globalFilters: { projects: [], machines: [] }, fleet: { slots: [] } }),
    subscribe: () => () => undefined,
  },
});

const { renderSessionComposer } = await import('./native-session-view-composer-renderers.js');
const { NativeSessionViewState: NativeSessionViewStateCtor } =
  await import('./native-session-view-state.js');
const { renderTerminalHeader } = await import('../../terminal/terminal-view-header.js');
const { WorkspacePin } = await import('../../shared/workspace-pin.js');

function makeSession(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: 'sess-1',
    generation: 'gen-1',
    hostPid: 1001,
    runner: 'claude',
    nativeSessionId: 'native-1',
    ownerPrincipalId: 'owner-1',
    executionNodeId: 'node-a',
    accountContextId: 'acct-1',
    cwd: '/workspace/demo',
    executable: 'claude',
    version: '1.0.0',
    model: 'sonnet',
    mode: 'default',
    accountMode: 'native',
    state: 'running',
    startedAt: '2026-12-07T09:00:00.000Z',
    capabilities: {
      modes: ['default', 'plan'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      steer: true,
      resume: true,
    },
    ...overrides,
  };
}

function defineFields<T extends object>(target: T, fields: Record<string, unknown>): T {
  for (const [key, value] of Object.entries(fields)) {
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return target;
}

function makeHost(overrides: Partial<NativeSessionViewState> = {}): NativeSessionViewState {
  const host: NativeSessionViewState = Object.create(NativeSessionViewStateCtor.prototype);
  return defineFields(host, {
    compact: false,
    hideQuickAsks: false,
    connected: true,
    busy: false,
    inputAllowed: true,
    historyCurrent: true,
    transcript: { events: [] },
    work: () => null,
    draft: '',
    draftAttachments: [],
    receipts: [],
    requests: [],
    pendingCommands: [],
    dragOver: false,
    slashActiveIndex: 0,
    slashDismissedDraft: '',
    slashNotice: '',
    displayMode: 'compact',
    composerShortcut: 'default',
    quickAskConfig: { version: 1, prompts: [] },
    voiceSttCapability: { enabled: false },
    voiceClips: [],
    voiceDictation: { phase: 'idle', active: false, target: null },
    manualSlotClosePrompt: null,
    selectedId: 'sess-1',
    session: makeSession(),
    responseDisabled: () => false,
    sessionKey: (suffix: string) => suffix,
    send: async () => undefined,
    create: async () => undefined,
    respond: async () => undefined,
    handleSelectSlashCommand: () => undefined,
    ...overrides,
  });
}

function renderComposerHtml(
  hostOverrides: Partial<NativeSessionViewState>,
  sessionOverrides: Partial<NativeSessionInfo> = {},
  lastReceipt?: NativeCommandReceipt,
) {
  const session = makeSession(sessionOverrides);
  const host = makeHost({ session, ...hostOverrides });
  const composerState = resolveCommandCenterComposerState({
    session,
    draft: host.draft,
    canSend: host.connected && host.inputAllowed && !host.busy,
    canStop: host.connected && host.inputAllowed && !host.busy,
    steerAvailable: true,
  });
  return litText(
    renderSessionComposer(host, {
      session,
      composerState,
      queuedFollowUps: [],
      outbox: [],
      canStop: true,
      slashMatches: [],
      contextFill: null,
      lastReceipt,
      canResume: false,
    }),
  );
}

test('composer hides Close session on compact tiles while keeping Stop, and styles Close session as destructive .danger in full view', () => {
  const compactRunning = renderComposerHtml({ compact: true, hideQuickAsks: false });
  assert.doesNotMatch(compactRunning, /data-testid="native-close"/);
  assert.match(compactRunning, /data-testid="native-stop"/);
  assert.match(compactRunning, /data-tooltip=Stop the running turn/);

  const fullRunning = renderComposerHtml({ compact: false, hideQuickAsks: false });
  assert.match(
    fullRunning,
    /class="danger"[\s\S]*?data-testid="native-close"[\s\S]*?data-tooltip="End this session on the host"[\s\S]*?Close session/,
  );
  assert.doesNotMatch(fullRunning, /data-testid="native-close"[^>]*title=/);
});

test('unfocused compact tiles hide focus hint and quiet delivery badges while keeping urgent delivery states visible', () => {
  const completedReceipt: NativeCommandReceipt = {
    commandId: 'cmd-1',
    generation: 'gen-1',
    state: 'completed',
    submitted: true,
    accepted: true,
  };
  const acceptedReceipt: NativeCommandReceipt = {
    commandId: 'cmd-2',
    generation: 'gen-1',
    state: 'accepted',
    submitted: true,
    accepted: true,
  };
  const failedReceipt: NativeCommandReceipt = {
    commandId: 'cmd-3',
    generation: 'gen-1',
    state: 'failed',
    submitted: true,
    accepted: false,
  };

  // Unfocused compact tile: no receipt, completed, and accepted stay quiet.
  for (const receipt of [undefined, completedReceipt, acceptedReceipt]) {
    const html = renderComposerHtml(
      { compact: true, hideQuickAsks: true },
      { state: 'idle' },
      receipt,
    );
    assert.doesNotMatch(html, /data-testid="native-focus-hint"/);
    assert.doesNotMatch(html, /data-testid="native-delivery"/);
    assert.doesNotMatch(html, /data-testid="native-shortcut-hint"/);
  }

  // Unfocused compact tile still surfaces a failed delivery receipt.
  const failedHtml = renderComposerHtml(
    { compact: true, hideQuickAsks: true },
    { state: 'idle' },
    failedReceipt,
  );
  assert.match(failedHtml, /data-testid="native-delivery"[^>]*>Failed</);
  assert.doesNotMatch(failedHtml, /data-testid="native-focus-hint"/);

  // Focused compact tile restores both delivery badge and focus hint.
  const focusedHtml = renderComposerHtml(
    { compact: true, hideQuickAsks: false },
    { state: 'idle' },
    completedReceipt,
  );
  assert.match(focusedHtml, /data-testid="native-delivery"[^>]*>Completed</);
  assert.match(focusedHtml, /data-testid="native-focus-hint"/);
});

test('receipts from an earlier generation do not put a notice above the composer', () => {
  const baseline = renderComposerHtml({ receipts: [] });
  for (const state of ['pending', 'unknown', 'accepted'] as const) {
    const receipt: NativeCommandReceipt = {
      commandId: `cmd-${state}`,
      generation: 'gen-0',
      state,
      submitted: true,
      accepted: state === 'accepted',
    };
    const html = renderComposerHtml({ receipts: [receipt] });
    assert.doesNotMatch(html, /unconfirmed outcome|not replayed on resume/, state);
    assert.equal(html, baseline, state);
  }
});

test('terminal pane header renders monochrome terminal glyph, compact workspace-pin, and fast non-stacking tooltips', () => {
  const html = litText(
    renderTerminalHeader({
      retiredTarget: false,
      retryAvailable: false,
      showInputBar: false,
      taskMarkdown: '',
      toolbar: null,
      reconnecting: false,
      recoveryMessage: '',
      copyToast: '',
      exited: false,
      inputText: '',
      setInputText: () => undefined,
      onReconnect: () => undefined,
      onInputKeydown: () => undefined,
      onSend: () => undefined,
      dropOverlay: null,
      attachmentTray: null,
      onDragEnter: () => undefined,
      onDragOver: () => undefined,
      onDragLeave: () => undefined,
      onDrop: () => undefined,
      targetLabel: 'slot-1',
      slotTerminal: false,
      isWorkerTarget: false,
      lifecycle: 'busy',
      runner: 'claude',
      model: 'sonnet',
      agent: 'working',
      mode: 'pty',
      attachPhase: 'live',
      summary: 'Fix chrome',
      nativeContent: false,
      slotId: '',
      runId: 'run-42',
      hasTarget: true,
      onHeaderClick: () => undefined,
      onCloseClick: () => undefined,
    }),
  );
  assert.match(html, /class="terminal-kind-icon"[^>]*data-tooltip=CLI terminal \(tmux\)/);
  assert.match(html, /class=terminal-glyph/);
  assert.match(html, /<workspace-pin[\s\S]*compact[\s\S]*tooltipPos="bottom-end"/);
  assert.match(html, /data-tooltip="Open workspace"/);
  assert.match(html, /data-tooltip="Open in Sessions"/);
  assert.match(html, /data-tooltip="Hide terminal pane from grid \(keeps session running\)"/);
  assert.doesNotMatch(
    html,
    /data-tooltip=[^>]*\btitle=|\btitle=[^>]*data-tooltip=/,
    'terminal header controls with data-tooltip must not stack native title',
  );

  const nativeHtml = litText(
    renderTerminalHeader({
      retiredTarget: false,
      retryAvailable: false,
      showInputBar: false,
      taskMarkdown: '',
      toolbar: null,
      reconnecting: false,
      recoveryMessage: '',
      copyToast: '',
      exited: false,
      inputText: '',
      setInputText: () => undefined,
      onReconnect: () => undefined,
      onInputKeydown: () => undefined,
      onSend: () => undefined,
      dropOverlay: null,
      attachmentTray: null,
      onDragEnter: () => undefined,
      onDragOver: () => undefined,
      onDragLeave: () => undefined,
      onDrop: () => undefined,
      targetLabel: 'slot-1',
      slotTerminal: false,
      isWorkerTarget: false,
      lifecycle: 'busy',
      runner: 'claude',
      model: 'sonnet',
      agent: 'working',
      mode: 'pty',
      attachPhase: 'live',
      summary: 'Native worker',
      nativeContent: true,
      slotId: 'slot-1',
      runId: '',
      hasTarget: true,
      onHeaderClick: () => undefined,
      onCloseClick: () => undefined,
    }),
  );
  assert.match(nativeHtml, /class="terminal-kind-icon"[^>]*data-tooltip=Native chat session/);
  assert.match(nativeHtml, /class=chat-glyph/);
});

test('workspace-pin keeps default text mode unchanged and renders compact icon mode with fast tooltip', () => {
  const defaultPin: InstanceType<typeof WorkspacePin> = defineFields(
    Object.create(WorkspacePin.prototype),
    {
      copilot: false,
      compact: false,
      tooltipPos: '',
      slotId: 'slot-1',
      runId: '',
      nativeSessionId: '',
      executionNodeId: '',
      workspaceScope: '',
      label: '',
    },
  );
  const defaultHtml = litText(defaultPin.render());
  assert.match(defaultHtml, /\+ Pin/);
  assert.match(defaultHtml, /title=Pin workspace/);
  assert.doesNotMatch(defaultHtml, /pin-glyph/);

  const compactPin: InstanceType<typeof WorkspacePin> = defineFields(
    Object.create(WorkspacePin.prototype),
    {
      copilot: false,
      compact: true,
      tooltipPos: 'bottom-end',
      slotId: '',
      runId: '',
      nativeSessionId: 'sess-1',
      executionNodeId: 'node-a',
      workspaceScope: '',
      label: 'alpha',
    },
  );
  const compactTpl = compactPin.render();
  const compactHtml = litText(compactTpl);
  assert.match(compactHtml, /class="pin-glyph"/);
  assert.match(compactHtml, /aria-label=Pin session/);
  assert.match(compactHtml, /data-tooltip=Pin session/);
  assert.match(compactHtml, /data-tooltip-pos=bottom-end/);
  assert.doesNotMatch(compactHtml, /\+ Pin/);
  assert.deepEqual(litBindings(compactTpl, 'title='), [nothing]);
});

test('Escape in the composer cancels the reply; Shift+Escape and a slash menu keep it', () => {
  const replyTarget = {
    author: 'assistant' as const,
    label: 'claude',
    preview: 'Which log?',
    quote: 'Which log?',
  };
  const press = (
    shiftKey: boolean,
    slashMatches: Parameters<typeof renderSessionComposer>[1]['slashMatches'],
  ) => {
    const session = makeSession();
    const host = makeHost({ session, replyTarget });
    const composer = renderSessionComposer(host, {
      session,
      composerState: resolveCommandCenterComposerState({
        session,
        draft: '',
        canSend: true,
        canStop: true,
        steerAvailable: true,
      }),
      queuedFollowUps: [],
      outbox: [],
      canStop: true,
      slashMatches,
      contextFill: null,
      lastReceipt: undefined,
      canResume: false,
    });
    assert.match(litText(composer), /native-reply-banner[\s\S]*Which log\?[\s\S]*native-message/);
    const keydown = litBindings(composer, '@keydown=')[0];
    assert(typeof keydown === 'function');
    Reflect.apply(keydown, undefined, [
      Object.assign(new Event('keydown'), { key: 'Escape', shiftKey }),
    ]);
    return host.replyTarget;
  };
  const compact = {
    id: 'compact',
    command: '/compact' as const,
    usage: '/compact',
    description: 'Compact the conversation',
    badge: 'Runner',
  };
  assert.equal(press(false, []), undefined);
  assert.equal(press(true, []), replyTarget);
  assert.equal(press(false, [compact]), replyTarget);
});

test('the composer lists messages on their way and reports the newest one in its footer', () => {
  const session = makeSession({ state: 'running' });
  const host = makeHost({ session, draft: 'next' });
  const composer = renderSessionComposer(host, {
    session,
    composerState: resolveCommandCenterComposerState({
      session,
      draft: 'next',
      canSend: true,
      canStop: true,
      steerAvailable: true,
    }),
    queuedFollowUps: [],
    outbox: [
      {
        commandId: 'cmd-1',
        text: 'first',
        attachmentCount: 0,
        state: 'sending',
        deliveryLabel: 'Sending…',
      },
    ],
    canStop: true,
    slashMatches: [],
    contextFill: null,
    lastReceipt: undefined,
    canResume: false,
  });
  const html = litText(composer);
  assert.match(html, /native-queued-strip[\s\S]*native-outbox-item[\s\S]*first[\s\S]*Sending…/);
  assert.match(html, /data-testid="native-delivery"[^>]*>Sending…</);
  assert.deepEqual(litBindings(composer, /data-testid="native-send"\s*\?disabled=$/), [false]);
});
