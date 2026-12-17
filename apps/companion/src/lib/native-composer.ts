import type { NativeSessionInfo } from '@farmslot/protocol';

export const NATIVE_COMPOSER_MIN_HEIGHT = 38;
export const NATIVE_COMPOSER_MAX_HEIGHT = 120;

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
 *   (per ADR-057, Queue stays reachable alongside Steer) + compact icon-only Stop. When Steer
 *   only interrupts the turn, Queue is primary and the secondary reads "Interrupt & send".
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
    if (input.canSteer && input.nativeSteer === false) {
      // Interrupt-backed steer cancels the turn and its work: Queue stays the default.
      primaryAction = queueAction;
      secondaryAction = {
        kind: 'steer',
        label: 'Interrupt & send',
        accessibilityLabel: 'Interrupt and send',
        accessibilityHint:
          'Cancels the running turn, including its active tool calls and subagents, then sends this message',
        testID: 'companion-native-steer',
        disabled: false,
        delivery: 'steer',
      };
    } else if (input.canSteer) {
      primaryAction = {
        kind: 'steer',
        label: 'Steer',
        accessibilityLabel: 'Steer',
        accessibilityHint: 'Adds this message to the running turn',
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
