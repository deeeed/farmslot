import { html, nothing, type TemplateResult } from 'lit';

import type { NativeSessionInfo } from '@farmslot/protocol';
import { nativeSessionSupportsSteer } from '@farmslot/protocol/client-cache';
import {
  type NativeQueuedFollowUp,
  resolveNativeQueuedFollowUps,
} from '@farmslot/protocol/native-session-models/queued-followups';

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
}

export function isNativeTurnActive(state: NativeSessionInfo['state'] | undefined): boolean {
  return state === 'running' || state === 'waiting';
}

/**
 * Resolve state-aware Command Center composer controls, matching Companion's `native-composer.ts`:
 * - Idle: single primary Send button (no Steer/Stop clutter).
 * - Active turn with empty draft: compact Stop button only (when interruptible).
 * - Active turn with draft and steer capability: primary Steer + secondary Queue + icon-only Stop.
 * - Active turn with draft without steer capability: primary Queue + icon-only Stop.
 */
export function resolveCommandCenterComposerState(
  input: CommandCenterComposerInput,
): CommandCenterComposerState {
  const turnActive = isNativeTurnActive(input.session?.state);
  const hasDraft = Boolean(input.draft.trim()) || Boolean(input.hasAttachments);
  const uploading = Boolean(input.uploadingAttachments);
  const localSlashReady = Boolean(input.localSlashReady);
  const resumeSend = !input.canSend && Boolean(input.canResumeSend);
  const nativeMidTurnSteer = Boolean(input.session?.capabilities.steer);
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
      shortcutHint: resumeSend ? 'Ctrl/⌘ + Enter to resume & send' : 'Ctrl/⌘ + Enter to send',
      primaryAction: {
        kind: 'send',
        label,
        ariaLabel: label,
        testId: 'native-send',
        disabled: (!input.canSend && !resumeSend && !localSlashReady) || !hasDraft || uploading,
      },
      secondaryAction: null,
      stopAction: null,
      showInterruptUnavailableNote: false,
    };
  }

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
      disabled: (!input.canSend && !localSlashReady) || uploading,
    };
    if (steerable && input.steerAvailable && !localSlashReady) {
      primaryAction = {
        kind: 'steer',
        label: 'Steer',
        title: nativeMidTurnSteer
          ? 'Add this message to the running turn'
          : 'Interrupts the current turn and sends this message',
        ariaLabel: 'Steer running turn',
        testId: 'native-steer',
        disabled: !input.canSend || uploading,
        delivery: 'steer',
      };
      secondaryAction = queueAction;
      shortcutHint = 'Ctrl/⌘ + Enter to steer';
    } else {
      primaryAction = queueAction;
      shortcutHint = 'Ctrl/⌘ + Enter to queue';
    }
  }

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
    shortcutHint,
    primaryAction,
    secondaryAction,
    stopAction,
    showInterruptUnavailableNote: !interruptible,
  };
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
    action.kind === 'steer' ? 'btn-steer' : '',
    action.kind === 'queue' && !options.primary ? 'btn-queue-secondary' : '',
  ]
    .filter(Boolean)
    .join(' ');
  if (action.testId === 'native-steer') {
    return html`<button
      type="button"
      class=${classes}
      title=${action.title ?? action.label}
      aria-label=${action.ariaLabel}
      data-testid="native-steer"
      ?disabled=${action.disabled}
      @click=${() => options.onSend(action.delivery)}
    >
      ${action.label}
    </button>`;
  }
  return html`<button
    type="button"
    class=${classes}
    title=${action.title ?? action.label}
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
    title=${stop.title}
    aria-label=${stop.ariaLabel}
    data-testid="native-stop"
    ?disabled=${stop.disabled}
    @click=${onStop}
  >
    <span class="stop-square" aria-hidden="true"></span>
    ${stop.compactIconOnly ? nothing : html`<span>${stop.label}</span>`}
  </button>`;
}
