import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  NativeCommandReceipt,
  NativeSessionEvent,
  NativeSessionInfo,
} from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

import {
  isComposerSubmit,
  isNativeTurnActive,
  renderComposerActionButton,
  renderComposerStopButton,
  renderQueuedFollowUpsStrip,
  resolveCommandCenterComposerState,
  resolveNativeQueuedFollowUps,
} from './native-composer-actions.js';

function makeSession(
  overrides: Partial<Pick<NativeSessionInfo, 'state' | 'generation' | 'capabilities'>> = {},
): Pick<NativeSessionInfo, 'state' | 'generation' | 'capabilities'> {
  return {
    state: 'idle',
    generation: 'gen-1',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
      steer: true,
      cancelQueued: true,
    },
    ...overrides,
  };
}

test('composer shortcuts preserve launch and reply defaults and ignore Alt and IME input', () => {
  const enter = {
    key: 'Enter',
    isComposing: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
  };
  // Each expected pair is [plain Enter, Shift+Enter].
  for (const [shortcut, reply, launch] of [
    ['default', [false, false], [true, false]],
    ['Enter', [true, false], [true, false]],
    ['Shift+Enter', [false, true], [false, true]],
  ] as const) {
    for (const launching of [false, true]) {
      const expected = launching ? launch : reply;
      for (const shiftKey of [false, true]) {
        const key = { ...enter, shiftKey };
        assert.equal(isComposerSubmit(key, shortcut, launching), expected[Number(shiftKey)]);
        assert.equal(isComposerSubmit({ ...key, ctrlKey: true }, shortcut, launching), true);
        assert.equal(isComposerSubmit({ ...key, metaKey: true }, shortcut, launching), true);
        assert.equal(isComposerSubmit({ ...key, altKey: true }, shortcut, launching), false);
        assert.equal(isComposerSubmit({ ...key, isComposing: true }, shortcut, launching), false);
      }
    }
  }
});

test('Queue first keeps Steer available as an explicit override', () => {
  const state = resolveCommandCenterComposerState({
    session: makeSession({ state: 'running' }),
    draft: 'Check the next change',
    canSend: true,
    canStop: true,
    steerAvailable: true,
    shortcut: 'Shift+Enter',
    delivery: 'queue',
  });
  assert.equal(state.primaryAction?.kind, 'queue');
  assert.equal(state.primaryAction?.delivery, undefined);
  assert.equal(state.secondaryAction?.kind, 'steer');
  assert.equal(state.secondaryAction?.delivery, 'steer');
  assert.equal(state.shortcutHint, 'Shift+Enter to queue · Alt/⌥ + Enter to steer');
});

test('isNativeTurnActive only treats running and waiting states as active', () => {
  assert.equal(isNativeTurnActive('running'), true);
  assert.equal(isNativeTurnActive('waiting'), true);
  assert.equal(isNativeTurnActive('idle'), false);
  assert.equal(isNativeTurnActive('closed'), false);
  assert.equal(isNativeTurnActive('failed'), false);
  assert.equal(isNativeTurnActive(undefined), false);
});

test('idle session renders single Send button with no Steer or Stop clutter', () => {
  const empty = resolveCommandCenterComposerState({
    session: makeSession({ state: 'idle' }),
    draft: '',
    canSend: true,
    canStop: false,
    steerAvailable: false,
    sendLabel: 'Send',
  });
  assert.equal(empty.turnActive, false);
  assert.equal(empty.primaryAction?.kind, 'send');
  assert.equal(empty.primaryAction?.testId, 'native-send');
  assert.equal(empty.primaryAction?.disabled, true);
  assert.equal(empty.secondaryAction, null);
  assert.equal(empty.stopAction, null);
  assert.equal(empty.showInterruptUnavailableNote, false);

  const typed = resolveCommandCenterComposerState({
    session: makeSession({ state: 'idle' }),
    draft: 'Run tests',
    canSend: true,
    canStop: false,
    steerAvailable: false,
    sendLabel: 'Send',
  });
  assert.equal(typed.primaryAction?.kind, 'send');
  assert.equal(typed.primaryAction?.disabled, false);
  assert.equal(typed.shortcutHint, 'Ctrl/⌘ + Enter to send');
});

test('running turn with empty draft renders compact Stop pill only when interruptible', () => {
  const state = resolveCommandCenterComposerState({
    session: makeSession({ state: 'running' }),
    draft: '   ',
    canSend: true,
    canStop: true,
    steerAvailable: true,
    sendLabel: 'Queue message',
  });
  assert.equal(state.turnActive, true);
  assert.equal(state.placeholder, 'Steer or queue message…');
  assert.equal(state.primaryAction, null);
  assert.equal(state.secondaryAction, null);
  assert.deepEqual(state.stopAction, {
    testId: 'native-stop',
    label: 'Stop',
    ariaLabel: 'Stop turn',
    title: 'Stop the running turn',
    disabled: false,
    compactIconOnly: false,
  });
  assert.equal(state.showInterruptUnavailableNote, false);
  const stopHtml = litText(renderComposerStopButton(state.stopAction!, () => {}));
  assert.match(stopHtml, /data-testid="native-stop"/);
  assert.match(stopHtml, />Stop</);
});

test('running turn with draft and steer capability renders primary Steer + secondary Queue + icon-only Stop', () => {
  const state = resolveCommandCenterComposerState({
    session: makeSession({ state: 'running' }),
    draft: 'Focus on edge cases',
    canSend: true,
    canStop: true,
    steerAvailable: true,
    sendLabel: 'Queue message',
  });
  assert.equal(state.primaryAction?.kind, 'steer');
  assert.equal(state.primaryAction?.testId, 'native-steer');
  assert.equal(state.primaryAction?.delivery, 'steer');
  assert.equal(state.primaryAction?.disabled, false);
  assert.equal(state.secondaryAction?.kind, 'queue');
  assert.equal(state.secondaryAction?.testId, 'native-send');
  assert.equal(state.secondaryAction?.label, 'Queue');
  assert.equal(state.secondaryAction?.disabled, false);
  assert.equal(state.stopAction?.compactIconOnly, true);
  assert.equal(state.shortcutHint, 'Ctrl/⌘ + Enter to steer · Alt/⌥ + Enter to queue');

  const steerHtml = litText(
    renderComposerActionButton(state.primaryAction!, { primary: true, onSend: () => {} }),
  );
  const queueHtml = litText(
    renderComposerActionButton(state.secondaryAction!, { primary: false, onSend: () => {} }),
  );
  const stopHtml = litText(renderComposerStopButton(state.stopAction!, () => {}));
  assert.match(steerHtml, /data-testid="native-steer"/);
  assert.match(steerHtml, /Steer/);
  assert.match(queueHtml, /data-testid="native-send"/);
  assert.match(queueHtml, /Queue/);
  assert.match(stopHtml, /icon-only/);
  assert.doesNotMatch(stopHtml, />Stop</);
});

test('active turn without steer capability renders primary Queue + icon-only Stop', () => {
  const waitingInterruptible = resolveCommandCenterComposerState({
    session: makeSession({
      state: 'waiting',
      capabilities: {
        ...makeSession().capabilities,
        steer: false,
        interrupt: true,
      },
    }),
    draft: 'After approval, run build',
    canSend: true,
    canStop: true,
    steerAvailable: false,
    sendLabel: 'Queue message',
  });
  assert.equal(waitingInterruptible.placeholder, 'Steer or queue message…');
  assert.equal(waitingInterruptible.primaryAction?.kind, 'queue');
  assert.equal(waitingInterruptible.primaryAction?.testId, 'native-send');
  assert.equal(waitingInterruptible.primaryAction?.label, 'Queue');
  assert.equal(waitingInterruptible.secondaryAction, null);
  assert.equal(waitingInterruptible.stopAction?.compactIconOnly, true);
  assert.equal(waitingInterruptible.shortcutHint, 'Ctrl/⌘ + Enter to queue');

  const nonSteerable = resolveCommandCenterComposerState({
    session: makeSession({
      state: 'running',
      capabilities: {
        ...makeSession().capabilities,
        steer: false,
        interrupt: false,
      },
    }),
    draft: 'Queue only',
    canSend: true,
    canStop: false,
    steerAvailable: false,
    sendLabel: 'Queue message',
  });
  assert.equal(nonSteerable.placeholder, 'Queue next message…');
  assert.equal(nonSteerable.primaryAction?.kind, 'queue');
  assert.equal(nonSteerable.secondaryAction, null);
});

test('interrupt-only running turn keeps Queue first and labels Interrupt & send, confirming running work', () => {
  const input = {
    session: makeSession({
      state: 'running',
      capabilities: {
        ...makeSession().capabilities,
        steer: undefined,
        interrupt: true,
      },
    }),
    draft: 'Switch to fixing tests now',
    canSend: true,
    canStop: true,
    steerAvailable: true,
    sendLabel: 'Queue message',
  };
  const idleTools = resolveCommandCenterComposerState(input);
  assert.equal(idleTools.placeholder, 'Steer or queue message…');
  assert.equal(idleTools.primaryAction?.kind, 'queue');
  assert.equal(idleTools.secondaryAction?.kind, 'steer');
  assert.equal(idleTools.secondaryAction?.label, 'Interrupt & send');
  assert.equal(idleTools.secondaryAction?.delivery, 'steer');
  assert.equal(
    idleTools.secondaryAction?.title,
    'Cancels the running turn, then sends this message',
  );
  assert.equal(idleTools.secondaryAction?.confirm, undefined);
  assert.equal(idleTools.stopAction?.compactIconOnly, true);

  const busy = resolveCommandCenterComposerState({ ...input, runningWork: true });
  assert.match(busy.secondaryAction?.title ?? '', /active tool calls and subagents/);
  assert.match(busy.secondaryAction?.confirm ?? '', /Send anyway\?/);
  // An explicit Steer preference does not put an interrupt first either.
  const preferSteer = resolveCommandCenterComposerState({ ...input, delivery: 'steer' });
  assert.equal(preferSteer.primaryAction?.kind, 'queue');
});

test('non-interruptible running session hides Stop and exposes interrupt unavailable note', () => {
  const state = resolveCommandCenterComposerState({
    session: makeSession({
      state: 'running',
      capabilities: {
        ...makeSession().capabilities,
        interrupt: false,
        steer: false,
      },
    }),
    draft: '',
    canSend: true,
    canStop: false,
    steerAvailable: false,
  });
  assert.equal(state.stopAction, null);
  assert.equal(state.showInterruptUnavailableNote, true);
});

test('closed resumable session exposes Resume & Send enabled when draft is present', () => {
  const empty = resolveCommandCenterComposerState({
    session: makeSession({ state: 'closed' }),
    draft: '',
    canSend: false,
    canResumeSend: true,
    canStop: false,
    steerAvailable: false,
    sendLabel: '',
  });
  assert.equal(empty.primaryAction?.label, 'Resume & Send');
  assert.equal(empty.primaryAction?.disabled, true);
  assert.match(empty.placeholder, /Resume conversation/);

  const withDraft = resolveCommandCenterComposerState({
    session: makeSession({ state: 'closed' }),
    draft: 'Pick up where we left off',
    canSend: false,
    canResumeSend: true,
    canStop: false,
    steerAvailable: false,
    sendLabel: '',
  });
  assert.equal(withDraft.primaryAction?.label, 'Resume & Send');
  assert.equal(withDraft.primaryAction?.disabled, false);
  assert.equal(withDraft.shortcutHint, 'Ctrl/⌘ + Enter to resume & send');
});

test('resolveNativeQueuedFollowUps waits for host queued receipts and preserves host queue order', () => {
  const session = makeSession({ state: 'running' });
  const events: NativeSessionEvent[] = [];

  // Unconfirmed local send (e.g. Steer or in-flight request without a queued receipt) is NOT shown as queued.
  assert.deepEqual(
    resolveNativeQueuedFollowUps({
      session,
      localCommand: {
        commandId: 'cmd-unconfirmed',
        generation: 'gen-1',
        text: 'Might be steering right now',
      },
      receipts: [],
      events,
    }),
    [],
  );

  // Remote client queued first, local browser queued second -> host receipt order is preserved!
  const receipts: NativeCommandReceipt[] = [
    {
      generation: 'gen-1',
      commandId: 'cmd-remote',
      state: 'pending',
      submitted: false,
      accepted: false,
      queued: true,
    },
    {
      generation: 'gen-1',
      commandId: 'cmd-local',
      state: 'pending',
      submitted: false,
      accepted: false,
      queued: true,
    },
  ];
  const items = resolveNativeQueuedFollowUps({
    session,
    localCommand: {
      commandId: 'cmd-local',
      generation: 'gen-1',
      text: 'Follow up with lint check\nand verify build',
    },
    receipts,
    events,
  });
  assert.equal(items.length, 2);
  assert.equal(items[0]?.commandId, 'cmd-remote');
  assert.equal(items[0]?.isLocal, false);
  assert.equal(items[0]?.editable, false);
  assert.equal(items[0]?.steerable, true);
  assert.equal(items[1]?.commandId, 'cmd-local');
  assert.equal(items[1]?.isLocal, true);
  assert.equal(items[1]?.cancelable, true);
  assert.equal(items[1]?.editable, true);
  // Only the first queued message drains next on interrupt; later queued rows omit Steer.
  assert.equal(items[1]?.steerable, false);

  const markup = litText(
    renderQueuedFollowUpsStrip({ items, disabled: false, onCancel: () => {}, onSteer: () => {} }),
  );
  assert.match(markup, /data-testid="native-queued-strip"/);
  assert.match(markup, /Queued follow-up from another client[\s\S]*Follow up with lint check/);
  assert.match(markup, /data-testid="native-queued-steer"/);
  assert.match(markup, /Steer/);
  assert.match(markup, /Cancel/);
  assert.match(markup, /Edit/);

  // A receipt already interrupting via steer renders its interrupting label and omits duplicate Steer.
  const interruptingItems = resolveNativeQueuedFollowUps({
    session,
    localCommand: {
      commandId: 'cmd-interrupting',
      generation: 'gen-1',
      text: 'Run now',
    },
    receipts: [
      {
        generation: 'gen-1',
        commandId: 'cmd-interrupting',
        state: 'pending',
        submitted: false,
        accepted: false,
        queued: true,
        steered: true,
      },
    ],
    events,
  });
  assert.equal(interruptingItems[0]?.deliveryLabel, 'Interrupting turn to send next');
  assert.equal(interruptingItems[0]?.steerable, false);
  const interruptingMarkup = litText(
    renderQueuedFollowUpsStrip({
      items: interruptingItems,
      disabled: false,
      onCancel: () => {},
      onSteer: () => {},
    }),
  );
  assert.doesNotMatch(interruptingMarkup, /data-testid="native-queued-steer"/);

  // Card/Compact-origin local commands label Cancel (not Edit), and worker-managed non-local receipts omit Cancel.
  const workerItems = resolveNativeQueuedFollowUps({
    session: { ...session, workerManaged: true },
    localCommand: {
      commandId: 'cmd-local',
      generation: 'gen-1',
      text: 'Compact summary prompt',
      origin: 'card',
    },
    receipts,
    events,
  });
  assert.equal(workerItems[0]?.cancelable, false);
  assert.equal(workerItems[1]?.cancelable, true);
  assert.equal(workerItems[1]?.editable, false);
  const workerMarkup = litText(
    renderQueuedFollowUpsStrip({ items: workerItems, disabled: false, onCancel: () => {} }),
  );
  assert.doesNotMatch(workerMarkup, />\s*Edit\s*</);
  assert.match(workerMarkup, />\s*Cancel\s*</);
});

test('renderQueuedFollowUpsStrip renders expandable details for remote receipt text, Other client badge, attachment pill, truncation notice, and legacy fallback', () => {
  const session = makeSession({ state: 'running' });
  const items = resolveNativeQueuedFollowUps({
    session,
    receipts: [
      {
        generation: 'gen-1',
        commandId: 'cmd-remote-rich',
        state: 'pending',
        submitted: false,
        accepted: false,
        queued: true,
        text: 'Inspect flaky checkout test\nSecond line with full context',
        textTruncated: true,
        attachmentCount: 2,
      },
      {
        generation: 'gen-1',
        commandId: 'cmd-remote-att-only',
        state: 'pending',
        submitted: false,
        accepted: false,
        queued: true,
        attachmentCount: 1,
      },
      {
        generation: 'gen-1',
        commandId: 'cmd-remote-legacy',
        state: 'pending',
        submitted: false,
        accepted: false,
        queued: true,
      },
    ],
    events: [],
  });

  assert.equal(items.length, 3);
  assert.equal(items[0]?.text, 'Inspect flaky checkout test\nSecond line with full context');
  assert.equal(items[0]?.textTruncated, true);
  assert.equal(items[0]?.attachmentCount, 2);
  assert.equal(items[1]?.text, undefined);
  assert.equal(items[1]?.attachmentCount, 1);
  assert.equal(items[2]?.text, undefined);
  assert.equal(items[2]?.attachmentCount, 0);

  const template = renderQueuedFollowUpsStrip({
    items,
    disabled: false,
    onSteer: () => {},
    onCancel: () => {},
  });
  const markup = litText(template);

  // Remote receipt with text renders expandable <details>, Other client chip, attachment pill, full text, and truncation caption.
  assert.match(
    markup,
    /<details[^>]*class="queued-details"[^>]*data-testid="native-queued-details"/,
  );
  assert.match(markup, /data-testid="native-queued-origin"[^>]*>Other client</);
  assert.match(markup, /Inspect flaky checkout test/);
  assert.match(markup, /data-testid="native-queued-attachments"[^>]*>2 attachments</);
  assert.match(
    markup,
    /data-testid="native-queued-full-text"[^>]*>\n?Inspect flaky checkout test\nSecond line with full context<\/pre/,
  );
  assert.match(
    markup,
    /data-testid="native-queued-truncated"[^>]*>[\s\S]*Queued prompt preview truncated at 4 KiB\./,
  );

  // Remote attachment-only receipt renders attachment summary + Other client badge without empty details.
  assert.match(markup, /1 attachment queued/);

  // Legacy remote receipt without text keeps fallback label and helpful host-upgrade tooltip.
  assert.match(
    markup,
    /title="?Queued from another client; prompt preview requires an updated host\."?[\s\S]*?>Queued follow-up from another client</,
  );

  // Steer and Cancel render as accessible siblings outside <details>/<summary>, so clicking them never toggles expansion.
  assert.match(markup, /<\/details>[\s\S]*?data-testid="native-queued-steer"/);
  assert.match(markup, /<\/details>[\s\S]*?data-testid="native-queued-cancel"/);
  assert.doesNotMatch(
    markup,
    /<summary[\s\S]*?data-testid="native-queued-steer"[\s\S]*?<\/summary>/,
  );
  assert.doesNotMatch(
    markup,
    /<summary[\s\S]*?data-testid="native-queued-cancel"[\s\S]*?<\/summary>/,
  );
});

test('the strip shows a message on its way even when the host queues nothing', () => {
  const html = litText(
    renderQueuedFollowUpsStrip({
      items: [],
      outbox: [
        {
          commandId: 'cmd-1',
          text: 'first',
          attachmentCount: 0,
          state: 'sending',
          deliveryLabel: 'Sending…',
        },
      ],
      disabled: false,
      onSteer: () => undefined,
      onCancel: () => undefined,
    }),
  );
  assert.match(html, /Queued \(1\)[\s\S]*first[\s\S]*Sending…/);
  assert.doesNotMatch(html, /native-outbox-retry/);
});
