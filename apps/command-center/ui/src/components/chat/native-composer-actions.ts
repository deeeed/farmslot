import { html, nothing, type TemplateResult } from 'lit';

import type { NativeSessionInfo } from '@farmslot/protocol';
import { nativeSessionSupportsSteer } from '@farmslot/protocol/client-cache';
import {
  type NativeQueuedFollowUp,
  resolveNativeQueuedFollowUps,
} from '@farmslot/protocol/native-session-models/queued-followups';

import type { ComposerDelivery, ComposerShortcut } from '../../utils/operator-prefs.js';

export { type NativeQueuedFollowUp, resolveNativeQueuedFollowUps };
export {
  type QueuedFollowUpEditState,
  renderQueuedFollowUpsStrip,
  type RenderQueuedFollowUpsStripOptions,
} from './native-queued-controls-ui.js';

export interface CommandCenterComposerAction {
  kind: 'send' | 'steer' | 'queue';
  label: string;
  title?: string;
  ariaLabel: string;
  testId: 'native-send' | 'native-steer';
  disabled: boolean;
  delivery?: 'steer';
  /** Asked before sending: what the send cancels. */
  confirm?: string;
}

export interface CommandCenterComposerStopAction {
  testId: 'native-stop';
  label: string;
  ariaLabel: string;
  title: string;
  disabled: boolean;
  compactIconOnly: boolean;
}

export interface CommandCenterComposerState {
  turnActive: boolean;
  placeholder: string;
  shortcutHint: string;
  primaryAction: CommandCenterComposerAction | null;
  secondaryAction: CommandCenterComposerAction | null;
  stopAction: CommandCenterComposerStopAction | null;
  showInterruptUnavailableNote: boolean;
}

export interface CommandCenterComposerInput {
  session?: Pick<NativeSessionInfo, 'state' | 'generation' | 'capabilities'>;
  draft: string;
  hasAttachments?: boolean;
  uploadingAttachments?: boolean;
  canSend: boolean;
  canResumeSend?: boolean;
  canStop: boolean;
  steerAvailable: boolean;
  localSlashReady?: boolean;
  sendLabel?: string;
  shortcut?: ComposerShortcut;
  delivery?: ComposerDelivery;
  /** A tool call or subagent is running: interrupting the turn cancels it. */
  runningWork?: boolean;
}

export function isComposerSubmit(
  event: Pick<KeyboardEvent, 'key' | 'isComposing' | 'altKey' | 'metaKey' | 'ctrlKey' | 'shiftKey'>,
  shortcut: ComposerShortcut,
  launching = false,
): boolean {
  if (event.key !== 'Enter' || event.isComposing || event.altKey) return false;
  if (event.metaKey || event.ctrlKey) return true;
  if (shortcut === 'default') return launching && !event.shiftKey;
  return event.shiftKey === (shortcut === 'Shift+Enter');
}

/** Sends with the other running-turn action (queue instead of steer, or the reverse). */
export const NATIVE_SECONDARY_SEND_SHORTCUT = 'Alt/⌥ + Enter';

export function isComposerSecondarySubmit(
  event: Pick<KeyboardEvent, 'key' | 'isComposing' | 'altKey' | 'metaKey' | 'ctrlKey' | 'shiftKey'>,
): boolean {
  return (
    event.key === 'Enter' &&
    event.altKey &&
    !event.isComposing &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey
  );
}

export function isNativeTurnActive(state: NativeSessionInfo['state'] | undefined): boolean {
  return state === 'running' || state === 'waiting';
}

/**
 * Resolve Command Center composer controls using the preferred running action:
 * - Idle: single primary Send button (no Steer/Stop clutter).
 * - Active turn with empty draft: compact Stop button only (when interruptible).
 * - Active turn with draft and steer capability: preferred action first, then the other action and Stop.
 * - Active turn with draft without steer capability: primary Queue + icon-only Stop.
 */
export function resolveCommandCenterComposerState(
  input: CommandCenterComposerInput,
): CommandCenterComposerState {
  const shortcut =
    !input.shortcut || input.shortcut === 'default' ? 'Ctrl/⌘ + Enter' : input.shortcut;
  const turnActive = isNativeTurnActive(input.session?.state);
  const hasDraft = Boolean(input.draft.trim()) || Boolean(input.hasAttachments);
  const resumeSend = !input.canSend && Boolean(input.canResumeSend);
  const steerable = nativeSessionSupportsSteer(input.session);
  const interruptible = Boolean(input.session?.capabilities.interrupt);

  const placeholder = turnActive
    ? steerable
      ? 'Steer or queue message…'
      : 'Queue next message…'
    : resumeSend
      ? 'Resume conversation and send a message…'
      : 'Message to agent…';

  if (!turnActive) {
    const label = resumeSend ? 'Resume & Send' : input.sendLabel || 'Send';
    return {
      turnActive: false,
      placeholder,
      shortcutHint: `${shortcut} to ${resumeSend ? 'resume & send' : 'send'}`,
      primaryAction: {
        kind: 'send',
        label,
        ariaLabel: label,
        testId: 'native-send',
        disabled:
          (!input.canSend && !resumeSend && !input.localSlashReady) ||
          !hasDraft ||
          Boolean(input.uploadingAttachments),
      },
      secondaryAction: null,
      stopAction: null,
      showInterruptUnavailableNote: false,
    };
  }

  const actions = resolveRunningActions(input, hasDraft, shortcut, steerable);
  const stopAction: CommandCenterComposerStopAction | null = interruptible
    ? {
        testId: 'native-stop',
        label: 'Stop',
        ariaLabel: 'Stop turn',
        title: 'Stop the running turn',
        disabled: !input.canStop,
        compactIconOnly: hasDraft,
      }
    : null;

  return {
    turnActive: true,
    placeholder,
    ...actions,
    stopAction,
    showInterruptUnavailableNote: !interruptible,
  };
}

function resolveRunningActions(
  input: CommandCenterComposerInput,
  hasDraft: boolean,
  shortcut: string,
  steerable: boolean,
) {
  const nativeMidTurnSteer = Boolean(input.session?.capabilities.steer);
  let primaryAction: CommandCenterComposerAction | null = null;
  let secondaryAction: CommandCenterComposerAction | null = null;
  let shortcutHint = steerable ? 'Type to steer or queue next turn' : 'Type to queue next turn';

  if (hasDraft) {
    const queueAction: CommandCenterComposerAction = {
      kind: 'queue',
      label: 'Queue',
      title: 'Queue for the next turn without interrupting',
      ariaLabel: input.sendLabel || 'Queue message',
      testId: 'native-send',
      disabled: (!input.canSend && !input.localSlashReady) || Boolean(input.uploadingAttachments),
    };
    if (steerable && input.steerAvailable && !input.localSlashReady) {
      // Without native mid-turn steering, Steer cancels the turn: say so, and keep Queue first.
      const steerAction: CommandCenterComposerAction = nativeMidTurnSteer
        ? {
            kind: 'steer',
            label: 'Steer',
            title: 'Add this message to the running turn',
            ariaLabel: 'Steer running turn',
            testId: 'native-steer',
            disabled: !input.canSend || Boolean(input.uploadingAttachments),
            delivery: 'steer',
          }
        : {
            kind: 'steer',
            label: 'Interrupt & send',
            title: input.runningWork
              ? 'Cancels the running turn, its active tool calls and subagents, then sends this message'
              : 'Cancels the running turn, then sends this message',
            ariaLabel: 'Interrupt the running turn and send',
            testId: 'native-steer',
            disabled: !input.canSend || Boolean(input.uploadingAttachments),
            delivery: 'steer',
            ...(input.runningWork
              ? {
                  confirm:
                    'Interrupt & send cancels the running turn, including its active tool calls and subagents. Send anyway? Queue waits for the turn instead.',
                }
              : {}),
          };
      const queueFirst = input.delivery === 'queue' || !nativeMidTurnSteer;
      primaryAction = queueFirst ? queueAction : steerAction;
      secondaryAction = queueFirst ? steerAction : queueAction;
    } else {
      primaryAction = queueAction;
    }
    shortcutHint = `${shortcut} to ${primaryAction.kind}`;
    if (secondaryAction)
      shortcutHint += ` · ${NATIVE_SECONDARY_SEND_SHORTCUT} to ${secondaryAction.kind}`;
  }

  return { primaryAction, secondaryAction, shortcutHint };
}

/** False when the operator declines what the action cancels. */
export function confirmComposerAction(action: CommandCenterComposerAction): boolean {
  return !action.confirm || globalThis.confirm(action.confirm);
}

export function renderComposerActionButton(
  action: CommandCenterComposerAction,
  options: {
    primary: boolean;
    onSend: (delivery?: 'steer') => void;
  },
): TemplateResult {
  const classes = [
    options.primary ? 'primary' : 'secondary',
    action.kind === 'steer' && options.primary ? 'btn-steer' : '',
    !options.primary ? 'btn-queue-secondary' : '',
  ]
    .filter(Boolean)
    .join(' ');
  if (action.testId === 'native-steer') {
    return html`<button
      type="button"
      class=${classes}
      data-tooltip=${action.title ?? action.label}
      data-tooltip-pos="top-start"
      aria-label=${action.ariaLabel}
      data-testid="native-steer"
      ?disabled=${action.disabled}
      @click=${() => {
        if (confirmComposerAction(action)) options.onSend(action.delivery);
      }}
    >
      ${action.label}
    </button>`;
  }
  return html`<button
    type="button"
    class=${classes}
    data-tooltip=${action.title ?? action.label}
    data-tooltip-pos="top-start"
    aria-label=${action.ariaLabel}
    data-testid="native-send"
    ?disabled=${action.disabled}
    @click=${() => options.onSend(action.delivery)}
  >
    ${action.label}
  </button>`;
}

export function renderComposerStopButton(
  stop: CommandCenterComposerStopAction,
  onStop: () => void,
): TemplateResult {
  return html`<button
    type="button"
    class="btn-stop ${stop.compactIconOnly ? 'icon-only' : ''}"
    data-tooltip=${stop.title}
    aria-label=${stop.ariaLabel}
    data-testid="native-stop"
    ?disabled=${stop.disabled}
    @click=${onStop}
  >
    <span class="stop-square" aria-hidden="true"></span>
    ${stop.compactIconOnly ? nothing : html`<span>${stop.label}</span>`}
  </button>`;
}
