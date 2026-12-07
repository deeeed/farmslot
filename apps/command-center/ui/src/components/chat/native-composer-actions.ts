import { html, nothing, type TemplateResult } from 'lit';

import type { NativeSessionInfo } from '@farmslot/protocol';
import { nativeSessionSupportsSteer } from '@farmslot/protocol/client-cache';
import {
  formatNativeQueuedAttachmentCount,
  formatNativeQueuedTruncatedNotice,
  NATIVE_QUEUED_LEGACY_HINT,
  type NativeQueuedFollowUp,
  resolveNativeQueuedFollowUps,
  summarizeNativeQueuedFollowUp,
} from '@farmslot/protocol/native-session-models/queued-followups';

export { type NativeQueuedFollowUp, resolveNativeQueuedFollowUps };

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

const QUEUED_ORIGIN_CHIP_STYLE =
  'font-size:10px;font-weight:600;padding:1px 6px;border-radius:999px;border:1px solid rgba(255,255,255,0.16);color:#94a3b8;flex-shrink:0;';
const QUEUED_ATTACHMENT_CHIP_STYLE =
  'font-size:10px;padding:1px 6px;border-radius:999px;background:rgba(255,255,255,0.08);color:#cbd5e1;flex-shrink:0;';
const QUEUED_SUMMARY_STYLE =
  'display:flex;align-items:center;gap:8px;cursor:pointer;list-style:none;min-width:0;';
const QUEUED_BODY_STYLE =
  'margin:6px 0 0;padding-top:6px;border-top:1px solid rgba(99,102,241,0.25);white-space:pre-wrap;word-break:break-word;max-height:220px;overflow-y:auto;font-family:inherit;user-select:text;line-height:1.45;';
const QUEUED_TRUNCATED_STYLE = 'margin-top:4px;font-size:11px;opacity:0.75;';

function renderQueuedActionButtons(
  item: NativeQueuedFollowUp,
  disabled: boolean,
  onCancel: (item: NativeQueuedFollowUp) => void,
  onSteer: ((item: NativeQueuedFollowUp) => void) | undefined,
  stopSummaryToggle: boolean,
): TemplateResult {
  const handleAction = (event: Event, fn: () => void) => {
    if (stopSummaryToggle) {
      event.preventDefault();
      event.stopPropagation();
    }
    fn();
  };
  return html`${item.steerable && onSteer
    ? html`<button
        type="button"
        class="queued-steer"
        data-testid="native-queued-steer"
        title="Interrupts the current turn and sends this message"
        ?disabled=${disabled}
        @click=${(event: Event) => handleAction(event, () => onSteer(item))}
      >
        Steer
      </button>`
    : nothing}${item.cancelable
    ? html`<button
        type="button"
        class="queued-cancel"
        data-testid="native-queued-edit"
        ?disabled=${disabled}
        @click=${(event: Event) => handleAction(event, () => onCancel(item))}
      >
        ${item.editable ? 'Edit' : 'Cancel'}
      </button>`
    : nothing}`;
}

function renderQueuedFollowUpItem(
  item: NativeQueuedFollowUp,
  disabled: boolean,
  onCancel: (item: NativeQueuedFollowUp) => void,
  onSteer?: (item: NativeQueuedFollowUp) => void,
): TemplateResult {
  const preview = summarizeNativeQueuedFollowUp(item);
  const attachmentPill = formatNativeQueuedAttachmentCount(item.attachmentCount);
  const hasFullText = Boolean(item.text?.trim());
  const originChip = !item.isLocal
    ? html`<span
        class="queued-origin"
        data-testid="native-queued-origin"
        style=${QUEUED_ORIGIN_CHIP_STYLE}
        >Other client</span
      >`
    : nothing;

  if (hasFullText) {
    return html`<div class="queued-item" data-testid="native-queued-item" style="display:block;">
      <details class="queued-details" data-testid="native-queued-details">
        <summary style=${QUEUED_SUMMARY_STYLE} title="Click to inspect full queued prompt">
          <span class="queued-badge">Queued</span>
          ${originChip}
          <span class="queued-preview">${preview}</span>
          ${attachmentPill
            ? html`<span
                class="queued-attachments"
                data-testid="native-queued-attachments"
                style=${QUEUED_ATTACHMENT_CHIP_STYLE}
                >${attachmentPill}</span
              >`
            : nothing}
          <span class="queued-meta">${item.deliveryLabel}</span>
          ${renderQueuedActionButtons(item, disabled, onCancel, onSteer, true)}
        </summary>
        <pre class="queued-body" data-testid="native-queued-full-text" style=${QUEUED_BODY_STYLE}>
${item.text}</pre
        >
        ${item.textTruncated
          ? html`<div
              class="queued-truncated"
              data-testid="native-queued-truncated"
              style=${QUEUED_TRUNCATED_STYLE}
            >
              ${formatNativeQueuedTruncatedNotice()}
            </div>`
          : nothing}
      </details>
    </div>`;
  }

  return html`<div class="queued-item" data-testid="native-queued-item">
    <span class="queued-badge">Queued</span>
    ${!item.isLocal && item.attachmentCount > 0 ? originChip : nothing}
    <span
      class="queued-preview"
      title=${!item.isLocal && item.attachmentCount === 0 ? NATIVE_QUEUED_LEGACY_HINT : nothing}
      >${preview}</span
    >
    <span class="queued-meta">${item.deliveryLabel}</span>
    ${renderQueuedActionButtons(item, disabled, onCancel, onSteer, false)}
  </div>`;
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
    ${items.map((item) => renderQueuedFollowUpItem(item, disabled, onCancel, onSteer))}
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
