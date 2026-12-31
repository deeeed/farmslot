import { html, nothing, type TemplateResult } from 'lit';
import { repeat } from 'lit/directives/repeat.js';

import type { NativeSessionInfo } from '@farmslot/protocol';
import {
  formatNativeQueuedAttachmentCount,
  formatNativeQueuedHeader,
  formatNativeQueuedTruncatedNotice,
  NATIVE_QUEUED_LEGACY_HINT,
  type NativeOutboxItem,
  type NativeQueuedFollowUp,
  nativeQueuedRowStatus,
  nativeSteerWaitingOnTool,
  summarizeNativeQueuedFollowUp,
} from '@farmslot/protocol/native-session-models/queued-followups';

import '../shared/voice-field.js';

import type { NativeSessionViewState } from './native-session-view/native-session-view-state.js';

export interface QueuedFollowUpEditState {
  commandId: string;
  draft: string;
  saving: boolean;
  error: string;
}

export interface RenderQueuedFollowUpsStripOptions {
  items: readonly NativeQueuedFollowUp[];
  /** Messages still on their way to the host, listed after the ones it holds. */
  outbox?: readonly NativeOutboxItem[];
  disabled: boolean;
  steeringAll?: boolean;
  editState?: QueuedFollowUpEditState;
  onCancel: (item: NativeQueuedFollowUp) => void;
  onSteer?: (item: NativeQueuedFollowUp) => void;
  onEditStart?: (item: NativeQueuedFollowUp) => void;
  onEditDraftChange?: (draft: string) => void;
  onEditSave?: () => void;
  onEditCancel?: () => void;
  onSteerAll?: (items: readonly NativeQueuedFollowUp[]) => void;
  onClearAll?: (items: readonly NativeQueuedFollowUp[]) => void;
  onRetry?: (commandId: string) => void;
  onDismiss?: (commandId: string) => void;
  /** Draws a message's files, or nothing when it cannot show them: their count stays instead. */
  renderAttachments?: (item: NativeQueuedFollowUp) => TemplateResult | undefined;
}

const QUEUED_HEADER_STYLE =
  'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 8px;border-radius:8px;background:rgba(99,102,241,0.12);border:1px solid rgba(99,102,241,0.28);font-size:11px;';
const QUEUED_HEADER_COUNT_STYLE = 'font-weight:600;color:#c7d2fe;';
const QUEUED_HEADER_ACTIONS_STYLE = 'display:flex;align-items:center;gap:6px;';
const QUEUED_STEER_ALL_STYLE =
  'padding:2px 8px;border-radius:6px;border:1px solid rgba(129,140,248,0.65);background:rgba(99,102,241,0.28);color:#e0e7ff;font-size:11px;font-weight:700;cursor:pointer;';
const QUEUED_CLEAR_ALL_STYLE =
  'padding:2px 7px;border-radius:6px;border:1px solid rgba(148,163,184,0.35);background:transparent;color:#94a3b8;font-size:11px;font-weight:600;cursor:pointer;';
const QUEUED_ORIGIN_CHIP_STYLE =
  'font-size:10px;font-weight:600;padding:1px 6px;border-radius:999px;border:1px solid rgba(255,255,255,0.16);color:#94a3b8;flex-shrink:0;';
const QUEUED_ATTACHMENT_CHIP_STYLE =
  'font-size:10px;padding:1px 6px;border-radius:999px;background:rgba(255,255,255,0.08);color:#cbd5e1;flex-shrink:0;';
const QUEUED_STATUS_STYLE =
  'flex-shrink:1;min-width:0;max-width:40%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
const QUEUED_SUMMARY_STYLE =
  'display:flex;align-items:center;gap:8px;cursor:pointer;list-style:none;min-width:0;';
const QUEUED_BODY_STYLE =
  'margin:6px 0 0;padding-top:6px;border-top:1px solid rgba(99,102,241,0.25);white-space:pre-wrap;word-break:break-word;max-height:220px;overflow-y:auto;font-family:inherit;user-select:text;line-height:1.45;';
const QUEUED_TRUNCATED_STYLE = 'margin-top:4px;font-size:11px;opacity:0.75;';
const QUEUED_EDIT_FORM_STYLE = 'display:flex;flex-direction:column;gap:6px;flex:1;min-width:0;';
const QUEUED_EDIT_INPUT_STYLE =
  'width:100%;box-sizing:border-box;min-height:60px;max-height:200px;resize:vertical;padding:6px 8px;border-radius:6px;border:1px solid rgba(129,140,248,0.55);background:rgba(15,23,42,0.75);color:inherit;font:inherit;font-size:12px;line-height:1.4;';
const QUEUED_EDIT_FOOTER_STYLE =
  'display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;';
const QUEUED_EDIT_HINT_STYLE = 'font-size:10px;color:#94a3b8;';
const QUEUED_EDIT_ERROR_STYLE =
  'font-size:11px;color:#fca5a5;background:rgba(239,68,68,0.12);border:1px solid rgba(239,68,68,0.35);border-radius:6px;padding:4px 8px;';
const QUEUED_ACTIONS_GROUP_STYLE = 'display:flex;align-items:center;gap:4px;flex-shrink:0;';

function renderQueueHeaderBar(
  items: readonly NativeQueuedFollowUp[],
  total: number,
  disabled: boolean,
  steeringAll: boolean,
  onSteerAll: RenderQueuedFollowUpsStripOptions['onSteerAll'],
  onClearAll: RenderQueuedFollowUpsStripOptions['onClearAll'],
): TemplateResult {
  const many = items.length >= 2;
  const cancelableItems = items.filter((item) => item.cancelable);
  return html`<div
    class="queued-header"
    data-testid="native-queued-header"
    style=${QUEUED_HEADER_STYLE}
  >
    <span class="queued-count" style=${QUEUED_HEADER_COUNT_STYLE}
      >${formatNativeQueuedHeader(total)}</span
    >
    <div class="queued-header-actions" style=${QUEUED_HEADER_ACTIONS_STYLE}>
      ${many && onSteerAll
        ? html`<button
            type="button"
            class="queued-steer-all"
            data-testid="native-queued-steer-all"
            title="Interrupt current turn and send all queued messages together"
            style=${QUEUED_STEER_ALL_STYLE}
            ?disabled=${disabled || steeringAll}
            @click=${() => onSteerAll(items)}
          >
            ${steeringAll ? 'Steering all…' : `Steer all (${items.length})`}
          </button>`
        : nothing}
      ${many && onClearAll && cancelableItems.length > 0
        ? html`<button
            type="button"
            class="queued-clear-all"
            data-testid="native-queued-clear-all"
            title="Cancel all queued follow-ups"
            style=${QUEUED_CLEAR_ALL_STYLE}
            ?disabled=${disabled || steeringAll}
            @click=${() => onClearAll(cancelableItems)}
          >
            Clear all
          </button>`
        : nothing}
    </div>
  </div>`;
}

function renderQueuedActionButtons(
  item: NativeQueuedFollowUp,
  disabled: boolean,
  onCancel: (item: NativeQueuedFollowUp) => void,
  onSteer: ((item: NativeQueuedFollowUp) => void) | undefined,
  onEditStart: ((item: NativeQueuedFollowUp) => void) | undefined,
): TemplateResult {
  const showInlineEdit = item.inlineEditable && Boolean(onEditStart);
  return html`<span class="queued-actions" style=${QUEUED_ACTIONS_GROUP_STYLE}
    >${item.steerable && onSteer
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
      : nothing}${showInlineEdit
      ? html`<button
          type="button"
          class="queued-cancel"
          data-testid="native-queued-edit"
          title="Edit queued message in place"
          ?disabled=${disabled}
          @click=${() => onEditStart?.(item)}
        >
          Edit
        </button>`
      : nothing}${item.cancelable
      ? !showInlineEdit && item.editable
        ? html`<button
            type="button"
            class="queued-cancel"
            data-testid="native-queued-edit"
            title="Return queued message to composer"
            ?disabled=${disabled}
            @click=${() => onCancel(item)}
          >
            Edit
          </button>`
        : html`<button
            type="button"
            class="queued-cancel"
            data-testid="native-queued-cancel"
            title="Cancel queued message"
            ?disabled=${disabled}
            @click=${() => onCancel(item)}
          >
            Cancel
          </button>`
      : nothing}</span
  >`;
}

function renderAttachmentPill(item: NativeQueuedFollowUp): TemplateResult | typeof nothing {
  const count = formatNativeQueuedAttachmentCount(item.attachmentCount);
  return count
    ? html`<span
        class="queued-attachments"
        data-testid="native-queued-attachments"
        style=${QUEUED_ATTACHMENT_CHIP_STYLE}
        >${count}</span
      >`
    : nothing;
}

/** The message's files, or undefined when only their count can be shown. */
function renderAttachments(
  item: NativeQueuedFollowUp,
  { renderAttachments: render }: Pick<RenderQueuedFollowUpsStripOptions, 'renderAttachments'>,
): TemplateResult | undefined {
  return item.attachments?.length ? render?.(item) : undefined;
}

function renderInlineQueuedEditor(
  item: NativeQueuedFollowUp,
  editState: QueuedFollowUpEditState,
  options: Pick<
    RenderQueuedFollowUpsStripOptions,
    'onEditDraftChange' | 'onEditSave' | 'onEditCancel' | 'renderAttachments'
  >,
): TemplateResult {
  const attachmentPill = renderAttachmentPill(item);
  const files = renderAttachments(item, options);
  const originChip = !item.isLocal
    ? html`<span
        class="queued-origin"
        data-testid="native-queued-origin"
        style=${QUEUED_ORIGIN_CHIP_STYLE}
        >Other client</span
      >`
    : nothing;
  return html`<div
    class="queued-item queued-item--editing"
    data-testid="native-queued-item"
    style="align-items:stretch;"
  >
    <div style=${QUEUED_EDIT_FORM_STYLE}>
      <div style="display:flex;align-items:center;gap:6px;">
        <span class="queued-badge">Editing</span>
        ${originChip} ${files ? nothing : attachmentPill}
      </div>
      ${files}
      <voice-field .subject=${item.commandId} ?disabled=${editState.saving}>
        <textarea
          class="queued-edit-input"
          data-testid="native-queued-edit-input"
          aria-label="Edit queued follow-up"
          rows="3"
          style=${QUEUED_EDIT_INPUT_STYLE}
          .value=${editState.draft}
          ?disabled=${editState.saving}
          @input=${(event: Event) => {
            options.onEditDraftChange?.((event.target as HTMLTextAreaElement).value);
          }}
          @keydown=${(event: KeyboardEvent) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              options.onEditSave?.();
            } else if (event.key === 'Escape') {
              event.preventDefault();
              options.onEditCancel?.();
            }
          }}
        ></textarea>
      </voice-field>
      ${editState.error
        ? html`<div
            class="queued-edit-error"
            role="alert"
            data-testid="native-queued-edit-error"
            style=${QUEUED_EDIT_ERROR_STYLE}
          >
            ${editState.error}
          </div>`
        : nothing}
      <div style=${QUEUED_EDIT_FOOTER_STYLE}>
        <span style=${QUEUED_EDIT_HINT_STYLE}>Ctrl/⌘ + Enter to save · Esc to cancel</span>
        <span style=${QUEUED_ACTIONS_GROUP_STYLE}>
          <button
            type="button"
            class="queued-steer"
            data-testid="native-queued-edit-save"
            ?disabled=${editState.saving || !editState.draft.trim()}
            @click=${() => options.onEditSave?.()}
          >
            ${editState.saving ? 'Saving…' : 'Save'}
          </button>
          <button
            type="button"
            class="queued-cancel"
            data-testid="native-queued-edit-cancel"
            ?disabled=${editState.saving}
            @click=${() => options.onEditCancel?.()}
          >
            Cancel
          </button>
        </span>
      </div>
    </div>
  </div>`;
}

function renderQueuedRowStatus(item: NativeQueuedFollowUp): TemplateResult | typeof nothing {
  const status = nativeQueuedRowStatus(item);
  return status
    ? html`<span class="queued-meta" data-testid="native-queued-status" style=${QUEUED_STATUS_STYLE}
        >${status}</span
      >`
    : nothing;
}

function renderQueuedFollowUpItem(
  item: NativeQueuedFollowUp,
  options: RenderQueuedFollowUpsStripOptions,
): TemplateResult {
  const { disabled, steeringAll, editState, onCancel, onSteer, onEditStart } = options;
  if (editState && editState.commandId === item.commandId) {
    return renderInlineQueuedEditor(item, editState, options);
  }
  const controlsDisabled = disabled || Boolean(steeringAll) || Boolean(editState?.saving);
  const preview = summarizeNativeQueuedFollowUp(item);
  const attachmentPill = renderAttachmentPill(item);
  const files = renderAttachments(item, options);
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
    return html`<div
      class="queued-item"
      data-testid="native-queued-item"
      style="align-items:flex-start;"
    >
      <div style="flex:1;min-width:0;">
        <details
          class="queued-details"
          data-testid="native-queued-details"
          style="margin:0;padding:0;border:0;"
        >
          <summary style=${QUEUED_SUMMARY_STYLE} title="Click to inspect full queued prompt">
            ${originChip}
            <span class="queued-preview">${preview}</span>
            ${files ? nothing : attachmentPill} ${renderQueuedRowStatus(item)}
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
        ${files}
      </div>
      ${renderQueuedActionButtons(item, controlsDisabled, onCancel, onSteer, onEditStart)}
    </div>`;
  }

  return html`<div class="queued-item" data-testid="native-queued-item">
    <div style="flex:1;min-width:0;">
      <div style="display:flex;align-items:center;gap:8px;">
        ${!item.isLocal && item.attachmentCount > 0 ? originChip : nothing}
        <span
          class="queued-preview"
          title=${!item.isLocal && item.attachmentCount === 0 ? NATIVE_QUEUED_LEGACY_HINT : nothing}
          >${preview}</span
        >
        ${renderQueuedRowStatus(item)}
      </div>
      ${files}
    </div>
    ${renderQueuedActionButtons(item, controlsDisabled, onCancel, onSteer, onEditStart)}
  </div>`;
}

/** Retry and Dismiss work on this message alone: the ones after it are already on their way. */
function renderOutboxItem(
  item: NativeOutboxItem,
  { disabled, onRetry, onDismiss }: RenderQueuedFollowUpsStripOptions,
): TemplateResult {
  return html`<div
    class="queued-item"
    data-testid="native-outbox-item"
    data-outbox-state=${item.state}
  >
    <span class="queued-preview" title=${item.text}>${summarizeNativeQueuedFollowUp(item)}</span>
    <span
      class="queued-meta"
      data-testid="native-outbox-status"
      style=${QUEUED_STATUS_STYLE}
      title=${item.error ?? nothing}
      >${item.deliveryLabel}</span
    >
    ${item.state === 'unconfirmed'
      ? html`<span class="queued-actions" style=${QUEUED_ACTIONS_GROUP_STYLE}>
          <button
            type="button"
            class="queued-steer"
            data-testid="native-outbox-retry"
            title="Send this message again; the host never runs it twice"
            ?disabled=${disabled}
            @click=${() => onRetry?.(item.commandId)}
          >
            Retry
          </button>
          <button
            type="button"
            class="queued-cancel"
            data-testid="native-outbox-dismiss"
            title="Remove this message here; the host keeps it if it arrived"
            @click=${() => onDismiss?.(item.commandId)}
          >
            Dismiss
          </button>
        </span>`
      : nothing}
  </div>`;
}

export function renderQueuedFollowUpsStrip(
  options: RenderQueuedFollowUpsStripOptions,
): TemplateResult | typeof nothing {
  const { items, outbox = [], disabled, steeringAll = false, onSteerAll, onClearAll } = options;
  const total = items.length + outbox.length;
  if (!total) return nothing;
  return html`<div
    class="queued-strip"
    role="status"
    aria-live="polite"
    data-testid="native-queued-strip"
  >
    ${renderQueueHeaderBar(items, total, disabled, steeringAll, onSteerAll, onClearAll)}
    ${repeat(
      items,
      // A row keeps its elements, so the focus and an open preview's way back survive the one above.
      (item) => item.commandId,
      (item) => renderQueuedFollowUpItem(item, options),
    )}
    ${outbox.map((item) => renderOutboxItem(item, options))}
  </div>`;
}

/** Why a steered message has no reply yet: the runner reads it once the running tool call returns. */
export function renderSteerWaitingNote(
  host: Pick<NativeSessionViewState, 'receipts' | 'transcript' | 'work'>,
  session: NativeSessionInfo,
  canStop: boolean,
) {
  const tool = nativeSteerWaitingOnTool(
    session,
    host.receipts,
    host.transcript.events,
    host.work()?.tool,
  );
  if (!tool) return nothing;
  return html`<p class="composer-note" role="status" data-testid="native-steer-waiting-tool">
    Steered message waits for the running ${tool} call to finish before the agent reads
    it.${canStop ? ' Stop interrupts the turn if it is urgent.' : ''}
  </p>`;
}
