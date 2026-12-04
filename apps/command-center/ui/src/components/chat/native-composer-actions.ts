import { html, nothing, type TemplateResult } from 'lit';

import type {
  NativeCommandReceipt,
  NativeSessionEvent,
  NativeSessionInfo,
} from '@farmslot/protocol';
import {
  nativeDeliveryLabel,
  nativeMessageCancelable,
  nativeMessageShown,
  nativeSessionSupportsSteer,
} from '@farmslot/protocol/client-cache';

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
  canStop: boolean;
  steerAvailable: boolean;
  localSlashReady?: boolean;
  sendLabel?: string;
}

export interface NativeQueuedFollowUp {
  commandId: string;
  text?: string;
  attachmentCount: number;
  deliveryLabel: string;
  cancelable: boolean;
  /** True only when canceling returns the queued message text back to the composer draft. */
  editable: boolean;
  /** True when interrupting the active turn will run this queued follow-up now. */
  steerable: boolean;
  isLocal: boolean;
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
  const nativeMidTurnSteer = Boolean(input.session?.capabilities.steer);
  const steerable = nativeSessionSupportsSteer(input.session);
  const interruptible = Boolean(input.session?.capabilities.interrupt);

  const placeholder = turnActive
    ? steerable
      ? 'Steer or queue message…'
      : 'Queue next message…'
    : 'Message to agent…';

  if (!turnActive) {
    const label = input.sendLabel || 'Send';
    return {
      turnActive: false,
      placeholder,
      shortcutHint: 'Ctrl/⌘ + Enter to send',
      primaryAction: {
        kind: 'send',
        label,
        ariaLabel: label,
        testId: 'native-send',
        disabled: (!input.canSend && !localSlashReady) || !hasDraft || uploading,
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

/**
 * Derive host-confirmed queued follow-up messages in host insertion order so the operator sees
 * what will run next directly in the composer without mislabeling unconfirmed/steered sends or
 * reordering messages queued by other clients.
 */
export function resolveNativeQueuedFollowUps(input: {
  session?: Pick<NativeSessionInfo, 'state' | 'generation' | 'capabilities' | 'workerManaged'>;
  localCommand?: {
    commandId: string;
    generation: string;
    text: string;
    attachments?: readonly unknown[];
    origin?: 'composer' | 'card';
  };
  receipts: readonly NativeCommandReceipt[];
  events: NativeSessionEvent[];
}): NativeQueuedFollowUp[] {
  const { session, localCommand, receipts, events } = input;
  if (!session) return [];
  const items: NativeQueuedFollowUp[] = [];
  const seen = new Set<string>();
  const matchingLocal =
    localCommand && localCommand.generation === session.generation ? localCommand : undefined;

  const queuedReceipts = receipts.filter(
    (receipt) =>
      receipt.generation === session.generation &&
      receipt.queued &&
      !receipt.submitted &&
      receipt.state !== 'failed' &&
      receipt.state !== 'completed' &&
      !nativeMessageShown(events, receipt.commandId),
  );
  const hasSteeredQueued = queuedReceipts.some((receipt) => receipt.steered);

  for (const receipt of queuedReceipts) {
    if (seen.has(receipt.commandId)) {
      continue;
    }
    seen.add(receipt.commandId);
    const isLocal = matchingLocal?.commandId === receipt.commandId;
    // Worker-managed sessions can contain gateway-issued instructions that reject cancellation,
    // so only expose cancel for non-local queued receipts on standalone sessions.
    const cancelable =
      (isLocal || !session.workerManaged) && nativeMessageCancelable(session, receipt);
    const editable = isLocal && matchingLocal?.origin !== 'card';
    // Only the first non-steered queued message is guaranteed to drain next on interrupt.
    const steerable =
      session.state === 'running' &&
      Boolean(session.capabilities.interrupt) &&
      !hasSteeredQueued &&
      items.length === 0;
    items.push({
      commandId: receipt.commandId,
      ...(isLocal && matchingLocal ? { text: matchingLocal.text } : {}),
      attachmentCount: isLocal && matchingLocal ? (matchingLocal.attachments?.length ?? 0) : 0,
      deliveryLabel: nativeDeliveryLabel(receipt),
      cancelable,
      editable,
      steerable,
      isLocal,
    });
  }

  return items;
}

function summarizeQueuedPreview(item: NativeQueuedFollowUp): string {
  const firstLine = item.text
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (firstLine) {
    return firstLine.length > 110 ? `${firstLine.slice(0, 109)}…` : firstLine;
  }
  if (item.attachmentCount > 0) {
    return item.attachmentCount === 1
      ? '1 attachment queued'
      : `${item.attachmentCount} attachments queued`;
  }
  return 'Queued follow-up from another client';
}

export function renderQueuedFollowUpsStrip(options: {
  items: readonly NativeQueuedFollowUp[];
  disabled: boolean;
  onCancel: (item: NativeQueuedFollowUp) => void;
  onSteer?: (item: NativeQueuedFollowUp) => void;
}): TemplateResult | typeof nothing {
  const { items, disabled, onCancel, onSteer } = options;
  if (!items.length) return nothing;
  return html`<div
    class="queued-strip"
    role="status"
    aria-live="polite"
    data-testid="native-queued-strip"
  >
    ${items.map(
      (item) =>
        html`<div class="queued-item" data-testid="native-queued-item">
          <span class="queued-badge">Queued</span>
          <span class="queued-preview">${summarizeQueuedPreview(item)}</span>
          <span class="queued-meta">${item.deliveryLabel}</span>
          ${item.steerable && onSteer
            ? html`<button
                type="button"
                class="queued-steer"
                data-testid="native-queued-steer"
                title="Interrupts the current turn and sends this message"
                ?disabled=${disabled}
                @click=${() => onSteer(item)}
              >
                Steer
              </button>`
            : nothing}
          ${item.cancelable
            ? html`<button
                type="button"
                class="queued-cancel"
                data-testid="native-queued-edit"
                ?disabled=${disabled}
                @click=${() => onCancel(item)}
              >
                ${item.editable ? 'Edit' : 'Cancel'}
              </button>`
            : nothing}
        </div>`,
    )}
  </div>`;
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
