import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isNativeTurnActive,
  NATIVE_COMPOSER_MAX_HEIGHT,
  NATIVE_COMPOSER_MIN_HEIGHT,
  nativeQueuedSteerAvailable,
  resolveNativeComposerState,
} from './native-composer';

test('isNativeTurnActive only treats running and waiting turns as active', () => {
  assert.equal(isNativeTurnActive('running'), true);
  assert.equal(isNativeTurnActive('waiting'), true);
  assert.equal(isNativeTurnActive('idle'), false);
  assert.equal(isNativeTurnActive('closed'), false);
  assert.equal(isNativeTurnActive('starting'), false);
  assert.equal(isNativeTurnActive(undefined), false);
});

test('idle session shows only a single Send button with no Steer or Stop clutter', () => {
  const empty = resolveNativeComposerState({
    sessionState: 'idle',
    draft: '',
    canSend: false,
    canSteer: false,
    canStop: false,
    steerable: true,
    interruptible: true,
    sendLabel: 'Send',
  });
  assert.equal(empty.turnActive, false);
  assert.equal(empty.placeholder, 'Message to agent');
  assert.deepEqual(empty.primaryAction, {
    kind: 'send',
    label: 'Send',
    accessibilityLabel: 'Send',
    testID: 'companion-native-send',
    disabled: true,
  });
  assert.equal(empty.secondaryAction, null);
  assert.equal(empty.stopAction, null);
  assert.equal(empty.showInterruptUnavailableNote, false);

  const typed = resolveNativeComposerState({
    sessionState: 'idle',
    draft: 'Line 1\nLine 2',
    canSend: true,
    canSteer: false,
    canStop: false,
    steerable: true,
    interruptible: true,
    sendLabel: 'Send',
  });
  assert.equal(typed.primaryAction?.kind, 'send');
  assert.equal(typed.primaryAction?.disabled, false);
  assert.equal(typed.stopAction, null);
});

test('running turn with empty draft shows only a compact Stop pill', () => {
  const running = resolveNativeComposerState({
    sessionState: 'running',
    draft: '   ',
    canSend: false,
    canSteer: false,
    canStop: true,
    steerable: true,
    interruptible: true,
    sendLabel: 'Queue message',
  });
  assert.equal(running.turnActive, true);
  assert.equal(running.placeholder, 'Steer or queue message…');
  assert.equal(running.primaryAction, null);
  assert.equal(running.secondaryAction, null);
  assert.deepEqual(running.stopAction, {
    testID: 'companion-native-stop',
    accessibilityLabel: 'Stop turn',
    disabled: false,
    compactIconOnly: false,
  });
  assert.equal(running.showInterruptUnavailableNote, false);
});

test('running turn with typed draft and steer capability shows Steer + secondary Queue + compact icon-only Stop', () => {
  const steering = resolveNativeComposerState({
    sessionState: 'running',
    draft: 'Focus on tests first',
    canSend: true,
    canSteer: true,
    canStop: true,
    steerable: true,
    interruptible: true,
    sendLabel: 'Queue message',
  });
  assert.deepEqual(steering.primaryAction, {
    kind: 'steer',
    label: 'Steer',
    accessibilityLabel: 'Steer',
    accessibilityHint: 'Adds this message to the running turn',
    testID: 'companion-native-steer',
    disabled: false,
    delivery: 'steer',
  });
  assert.deepEqual(steering.secondaryAction, {
    kind: 'queue',
    label: 'Queue',
    accessibilityLabel: 'Queue message',
    testID: 'companion-native-send',
    disabled: false,
  });
  assert.deepEqual(steering.stopAction, {
    testID: 'companion-native-stop',
    accessibilityLabel: 'Stop turn',
    disabled: false,
    compactIconOnly: true,
  });
});

test('running turn with interrupt-backed steer shows truthful interrupt accessibilityHint alongside Queue', () => {
  const steering = resolveNativeComposerState({
    sessionState: 'running',
    draft: 'Focus on tests first',
    canSend: true,
    canSteer: true,
    canStop: true,
    steerable: true,
    nativeSteer: false,
    interruptible: true,
    sendLabel: 'Queue message',
  });
  assert.deepEqual(steering.primaryAction, {
    kind: 'steer',
    label: 'Steer',
    accessibilityLabel: 'Steer',
    accessibilityHint: 'Interrupts the current turn and sends this message',
    testID: 'companion-native-steer',
    disabled: false,
    delivery: 'steer',
  });
  assert.equal(steering.secondaryAction?.kind, 'queue');
  assert.equal(steering.stopAction?.compactIconOnly, true);
});

test('active turn without steer capability falls back to contextual Queue + Stop when draft is typed', () => {
  const queueing = resolveNativeComposerState({
    sessionState: 'waiting',
    draft: 'After approval, run lint',
    canSend: true,
    canSteer: false,
    canStop: true,
    steerable: false,
    interruptible: true,
    sendLabel: 'Queue message',
  });
  assert.equal(queueing.placeholder, 'Queue next message…');
  assert.deepEqual(queueing.primaryAction, {
    kind: 'queue',
    label: 'Queue',
    accessibilityLabel: 'Queue message',
    testID: 'companion-native-send',
    disabled: false,
  });
  assert.equal(queueing.secondaryAction, null);
  assert.equal(queueing.stopAction?.compactIconOnly, true);
});

test('non-interruptible running session hides Stop and surfaces note only while active', () => {
  const running = resolveNativeComposerState({
    sessionState: 'running',
    draft: '',
    canSend: false,
    canSteer: false,
    canStop: false,
    steerable: false,
    interruptible: false,
    sendLabel: 'Queue message',
  });
  assert.equal(running.stopAction, null);
  assert.equal(running.showInterruptUnavailableNote, true);

  const idle = resolveNativeComposerState({
    sessionState: 'idle',
    draft: '',
    canSend: false,
    canSteer: false,
    canStop: false,
    steerable: false,
    interruptible: false,
    sendLabel: 'Send',
  });
  assert.equal(idle.showInterruptUnavailableNote, false);
});

test('composer height bounds support auto-growing multiline input with scroll cap', () => {
  assert.ok(NATIVE_COMPOSER_MIN_HEIGHT >= 36 && NATIVE_COMPOSER_MIN_HEIGHT <= 44);
  assert.ok(NATIVE_COMPOSER_MAX_HEIGHT >= 100 && NATIVE_COMPOSER_MAX_HEIGHT <= 160);
  assert.ok(NATIVE_COMPOSER_MAX_HEIGHT > NATIVE_COMPOSER_MIN_HEIGHT);
});

test('nativeQueuedSteerAvailable offers 1-tap Steer only for unsubmitted queued messages while running', () => {
  const runningInterruptible = {
    state: 'running' as const,
    capabilities: {
      modes: ['default' as const],
      streaming: true,
      tools: true,
      approvals: true,
      questions: false,
      interrupt: true,
      resume: true,
    },
  };
  const queued = {
    commandId: 'c1',
    generation: 'g1',
    state: 'pending' as const,
    queued: true,
    submitted: false,
    accepted: false,
  };
  assert.equal(nativeQueuedSteerAvailable(runningInterruptible, queued, true, false), true);
  assert.equal(
    nativeQueuedSteerAvailable(runningInterruptible, { ...queued, steered: true }, true, false),
    false,
  );
  assert.equal(
    nativeQueuedSteerAvailable({ ...runningInterruptible, state: 'idle' }, queued, true, false),
    false,
  );
  assert.equal(
    nativeQueuedSteerAvailable(
      {
        ...runningInterruptible,
        capabilities: { ...runningInterruptible.capabilities, interrupt: false },
      },
      queued,
      true,
      false,
    ),
    false,
  );
  assert.equal(nativeQueuedSteerAvailable(runningInterruptible, queued, false, false), false);
  assert.equal(nativeQueuedSteerAvailable(runningInterruptible, queued, true, true), false);
  // Only the first queued command in the generation is steerable when multiple messages are queued.
  assert.equal(
    nativeQueuedSteerAvailable(runningInterruptible, queued, true, false, [
      { ...queued, commandId: 'c0' },
      queued,
    ]),
    false,
  );
  assert.equal(
    nativeQueuedSteerAvailable(runningInterruptible, queued, true, false, [
      queued,
      { ...queued, commandId: 'c2' },
    ]),
    true,
  );
  assert.equal(
    nativeQueuedSteerAvailable(runningInterruptible, queued, true, false, [
      queued,
      { ...queued, commandId: 'c-steer', steered: true },
    ]),
    false,
  );
});
