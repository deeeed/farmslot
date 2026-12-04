import type { NativeCommandReceipt, NativeSessionInfo } from '@farmslot/protocol';

export const NATIVE_COMPOSER_MIN_HEIGHT = 38;
export const NATIVE_COMPOSER_MAX_HEIGHT = 120;

/**
 * Whether an already-queued message can interrupt the active turn to send next.
 * Only true when this receipt is the next queued command the host will drain (no steered or
 * earlier queued message ahead of it in the same generation).
 */
export function nativeQueuedSteerAvailable(
  session: Pick<NativeSessionInfo, 'state' | 'capabilities'> | undefined,
  receipt: NativeCommandReceipt | undefined,
  writable: boolean,
  busy: boolean,
  commands?: readonly NativeCommandReceipt[],
): boolean {
  if (
    !receipt?.queued ||
    receipt.submitted ||
    receipt.steered ||
    session?.state !== 'running' ||
    !session.capabilities.interrupt ||
    !writable ||
    busy
  ) {
    return false;
  }
  if (!commands?.length) return true;
  const pendingQueued = commands.filter(
    (entry) =>
      entry.generation === receipt.generation &&
      entry.queued &&
      !entry.submitted &&
      entry.state !== 'failed' &&
      entry.state !== 'completed',
  );
  if (pendingQueued.some((entry) => entry.steered)) return false;
  return !pendingQueued.length || pendingQueued[0]!.commandId === receipt.commandId;
}

export interface NativeComposerPrimaryAction {
  kind: 'send' | 'steer' | 'queue';
  label: string;
  accessibilityLabel: string;
  accessibilityHint?: string;
  testID: 'companion-native-send' | 'companion-native-steer';
  disabled: boolean;
  delivery?: 'steer';
}

export interface NativeComposerStopAction {
  testID: 'companion-native-stop';
  accessibilityLabel: string;
  disabled: boolean;
  compactIconOnly: boolean;
}

export interface NativeComposerState {
  turnActive: boolean;
  placeholder: string;
  primaryAction: NativeComposerPrimaryAction | null;
  secondaryAction: NativeComposerPrimaryAction | null;
  stopAction: NativeComposerStopAction | null;
  showInterruptUnavailableNote: boolean;
}

export interface NativeComposerInput {
  sessionState?: NativeSessionInfo['state'];
  draft: string;
  hasAttachments?: boolean;
  canSend: boolean;
  canSteer: boolean;
  canStop: boolean;
  steerable: boolean;
  /** True for native mid-turn steer (`capabilities.steer`), false for interrupt-backed steer. */
  nativeSteer?: boolean;
  interruptible: boolean;
  sendLabel: string;
}

export function isNativeTurnActive(state: NativeSessionInfo['state'] | undefined): boolean {
  return state === 'running' || state === 'waiting';
}

/**
 * Resolves the state-aware composer controls for Native Chat:
 * - Idle: single primary Send button (no Steer/Stop clutter).
 * - Active turn with empty draft: compact Stop pill only (when interruptible).
 * - Active turn with typed draft and steer capability: primary Steer + compact secondary Queue
 *   (per ADR-057, Queue stays reachable alongside Steer) + compact icon-only Stop.
 * - Active turn with typed draft without steer capability: primary Queue + compact icon-only Stop.
 */
export function resolveNativeComposerState(input: NativeComposerInput): NativeComposerState {
  const turnActive = isNativeTurnActive(input.sessionState);
  const hasDraft = Boolean(input.draft.trim()) || Boolean(input.hasAttachments);

  const placeholder = turnActive
    ? input.steerable
      ? 'Steer or queue message…'
      : 'Queue next message…'
    : 'Message to agent';

  if (!turnActive) {
    return {
      turnActive: false,
      placeholder,
      primaryAction: {
        kind: 'send',
        label: 'Send',
        accessibilityLabel: 'Send',
        testID: 'companion-native-send',
        disabled: !input.canSend,
      },
      secondaryAction: null,
      stopAction: null,
      showInterruptUnavailableNote: false,
    };
  }

  let primaryAction: NativeComposerPrimaryAction | null = null;
  let secondaryAction: NativeComposerPrimaryAction | null = null;
  if (hasDraft) {
    const queueAction: NativeComposerPrimaryAction = {
      kind: 'queue',
      label: 'Queue',
      accessibilityLabel: input.sendLabel || 'Queue message',
      testID: 'companion-native-send',
      disabled: !input.canSend,
    };
    if (input.canSteer) {
      primaryAction = {
        kind: 'steer',
        label: 'Steer',
        accessibilityLabel: 'Steer',
        accessibilityHint:
          input.nativeSteer === false
            ? 'Interrupts the current turn and sends this message'
            : 'Adds this message to the running turn',
        testID: 'companion-native-steer',
        disabled: false,
        delivery: 'steer',
      };
      secondaryAction = queueAction;
    } else {
      primaryAction = queueAction;
    }
  }

  const stopAction: NativeComposerStopAction | null = input.interruptible
    ? {
        testID: 'companion-native-stop',
        accessibilityLabel: 'Stop turn',
        disabled: !input.canStop,
        compactIconOnly: hasDraft,
      }
    : null;

  return {
    turnActive: true,
    placeholder,
    primaryAction,
    secondaryAction,
    stopAction,
    showInterruptUnavailableNote: !input.interruptible,
  };
}
