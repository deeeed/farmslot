import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type {
  BacklogItem,
  BacklogListResult,
  DispatchQueueListResult,
  DispatchQueueReorderResult,
  DispatchQueueUpdateResult,
  QueueItem,
  SlotStatus,
  WorkGraphListResult,
  WorkGraphProjection,
} from '@farmslot/protocol';
import { Methods, sourceObservationAge } from '@farmslot/protocol';

import './queue-item-editor.js';

import { gateway } from '../../gateway-client.js';
import {
  type AppState,
  backlogQuery,
  getState,
  queueQuery,
  subscribe,
  workGraphsQuery,
} from '../../state.js';
import { evalArmBadgeStyles } from '../evals/eval-arm-badges.js';
import { renderFlowBadge } from '../shared/flow-badge.js';
import { heldDataIsSaved, ResourceQueryController } from '../shared/resource-query-controller.js';
import { renderRunnerModelBadge } from '../shared/runner-model-badge-render.js';

import {
  graphContext,
  isOrphanedBacklogQueueItemForUi,
  isQueueItemStarting,
  queueBlocker,
  queueItemLabel,
  queueMinimized,
  queueRemoveRequestForUi,
  queueSlotChip,
  queueSummary,
} from './dispatch-queue-panel-model.js';
import { dispatchQueuePanelStyles } from './dispatch-queue-panel-styles.js';
import {
  renderProjectPill,
  renderQueueSummary,
  renderQueueToggle,
} from './dispatch-queue-panel-summary.js';
import { queueItemMinPriority, type QueueItemPatch } from './queue-item-edit-model.js';

@customElement('dispatch-queue-panel')
export class DispatchQueuePanel extends LitElement {
  @property({ attribute: false }) items: QueueItem[] = [];
  @property({ type: Boolean, reflect: true }) compact = false;
  @property({ type: Boolean }) readonly = false;
  @property({ attribute: 'panel-title' }) panelTitle = 'Queue';

  @state() private _dragId = '';
  @state() private _busyItem = '';
  @state() private _error = '';
  @state() private _pickerItemId = '';
  @state() private _editorItemId = '';
  @state() private _notice = '';
  /** The operator's own Minimize or Expand; null follows the length of the queue. */
  @state() private _minimizeChoice: boolean | null = null;
  @state() private _slots: SlotStatus[] = [];
  @state() private _backlogItems: BacklogItem[] = [];
  @state() private _workGraphs: WorkGraphProjection[] = [];
  private readonly _queueQuery = new ResourceQueryController<DispatchQueueListResult>(this, () =>
    this._syncState(getState()),
  );
  private readonly _backlogQuery = new ResourceQueryController<BacklogListResult>(this, () =>
    this._syncState(getState()),
  );
  private readonly _graphsQuery = new ResourceQueryController<WorkGraphListResult>(this, () =>
    this._syncState(getState()),
  );
  private get _commandsReady(): boolean {
    return this._queueQuery.ready && this._backlogQuery.ready;
  }
  private get _rows(): QueueItem[] {
    return this.items;
  }
  private _locked(item: QueueItem): boolean {
    return (
      this.readonly ||
      !this._commandsReady ||
      this._busyItem === item.id ||
      isQueueItemStarting(item)
    );
  }
  private _requireCurrentQueue(): void {
    this._queueQuery.requireReady();
    this._backlogQuery.requireReady();
  }
  private _unsub?: () => void;

  static styles = [evalArmBadgeStyles, dispatchQueuePanelStyles];

  connectedCallback(): void {
    super.connectedCallback();
    this._queueQuery.setQuery(queueQuery);
    this._backlogQuery.setQuery(backlogQuery);
    this._graphsQuery.setQuery(workGraphsQuery);
    this._syncState(getState());
    this._unsub = subscribe((state) => this._syncState(state));
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._unsub?.();
    this._unsub = undefined;
  }

  private _syncState(state: AppState): void {
    this._slots = state.fleet?.slots ?? [];
    this._backlogItems = this._backlogQuery.state.data?.items ?? [];
    this._workGraphs = this._graphsQuery.state.data?.graphs ?? [];
  }

  private _isOrphan(item: QueueItem): boolean {
    return this._backlogQuery.ready && isOrphanedBacklogQueueItemForUi(item, this._backlogItems);
  }

  private async _remove(item: QueueItem): Promise<void> {
    this._busyItem = item.id;
    this._error = '';
    try {
      this._requireCurrentQueue();
      const request = queueRemoveRequestForUi(item, this._backlogItems);
      await gateway.request(request.method, request.params);
    } catch (error) {
      this._error = error instanceof Error ? error.message : String(error);
    } finally {
      this._busyItem = '';
    }
  }

  private async _update(item: QueueItem, patch: QueueItemPatch): Promise<void> {
    this._busyItem = item.id;
    this._error = '';
    try {
      await this._save(item, patch);
    } catch (error) {
      this._error = error instanceof Error ? error.message : String(error);
    } finally {
      this._busyItem = '';
    }
  }

  private readonly _save = async (
    item: QueueItem,
    patch: QueueItemPatch,
  ): Promise<DispatchQueueUpdateResult> => {
    this._requireCurrentQueue();
    const result = await gateway.request<DispatchQueueUpdateResult>(Methods.DISPATCH_QUEUE_UPDATE, {
      itemId: item.id,
      ...patch,
    });
    this._notice = result.authorshipNotice ?? '';
    return result;
  };

  /** A press anywhere on the row opens it, except on the row's own controls. */
  private _openFromRow(event: MouseEvent, item: QueueItem): void {
    const target = event.target instanceof Element ? event.target : null;
    if (!target?.closest('button, input, label, .handle, .picker')) this._editorItemId = item.id;
  }

  private _renderEditor() {
    if (!this._editorItemId) return nothing;
    const item = this._rows.find((candidate) => candidate.id === this._editorItemId);
    return html`<queue-item-editor
      .item=${item}
      .slots=${this._slots}
      .readonly=${this.readonly}
      .ready=${this._commandsReady}
      .orphaned=${Boolean(item && this._isOrphan(item))}
      .save=${this._save}
      @dismiss=${() => {
        this._editorItemId = '';
      }}
      @save-refused=${(event: CustomEvent<string>) => {
        this._error = event.detail;
      }}
    ></queue-item-editor>`;
  }

  private _slotOptions(item: QueueItem): SlotStatus[] {
    const preferred = (slot: SlotStatus) => (slot.project === item.project ? 0 : 1);
    return [...this._slots].sort(
      (a, b) =>
        preferred(a) - preferred(b) ||
        a.machine.localeCompare(b.machine) ||
        a.slot.localeCompare(b.slot),
    );
  }

  private _slotDisabled(slot: SlotStatus, item: QueueItem): boolean {
    return slot.project !== item.project || slot.enabled === false || slot.dispatchable === false;
  }

  private _slotDisabledReason(slot: SlotStatus, item: QueueItem): string {
    if (slot.project !== item.project)
      return `project ${slot.project || 'unknown'} does not match ${item.project}`;
    if (slot.enabled === false) return 'slot disabled';
    if (slot.dispatchable === false) return 'slot not dispatchable';
    return '';
  }

  private _slotAgentLabel(slot: SlotStatus): string {
    if (slot.agent === 'working') return 'busy';
    if (slot.agent === 'idle') return 'available';
    return slot.agent || 'available';
  }

  private _slotMeta(slot: SlotStatus, item: QueueItem): string {
    const reasons = [
      slot.lifecycle,
      this._slotAgentLabel(slot),
      slot.branch || 'no branch',
      this._slotDisabledReason(slot, item),
    ].filter(Boolean);
    return reasons.join(' · ');
  }

  private _slotChecked(item: QueueItem, slotId: string): boolean {
    return (item.allowedSlots ?? []).includes(slotId);
  }

  private async _toggleSlot(item: QueueItem, slotId: string, checked: boolean): Promise<void> {
    const current = item.allowedSlots ?? [];
    const next = checked
      ? [...new Set([...current, slotId])]
      : current.filter((candidate) => candidate !== slotId);
    await this._update(item, { allowedSlots: next.length ? next : null });
  }

  private _renderSlotChip(item: QueueItem) {
    const chip = queueSlotChip(item);
    return html`<span class="arm-chip" data-testid="queue-slot-chip" title=${chip.title}
      >${chip.text}</span
    >`;
  }

  /** The same badges Runs and Evals show; the slot is here only when the row has no slot control. */
  private _renderBadges(item: QueueItem) {
    return html`<div class="arm-badges" data-testid="queue-badges">
      ${renderProjectPill(item.project)} ${renderFlowBadge(item.flowType)}
      ${item.queueKind === 'eval-cell'
        ? html`<span class="arm-chip" data-testid="queue-eval-chip">EVAL</span>`
        : nothing}
      ${renderRunnerModelBadge(
        {
          runner: item.runner,
          model: item.model,
          effort: item.effort ?? '',
          hideDefaultEffort: true,
        },
        '',
      )}
      ${this.compact ? this._renderSlotChip(item) : nothing}
    </div>`;
  }

  private _renderSlotControl(item: QueueItem) {
    if (this.compact) return nothing;
    const open = this._pickerItemId === item.id;
    return html`
      <div class="slot-control">
        ${this._renderSlotChip(item)}
        <button
          title="Choose allowed slots"
          ?disabled=${this._locked(item)}
          @click=${() => {
            this._pickerItemId = open ? '' : item.id;
          }}
        >
          ${open ? 'Close' : 'Change'}
        </button>
      </div>
    `;
  }

  private _renderSlotPickerDetails(item: QueueItem) {
    if (this.compact || this._pickerItemId !== item.id) return nothing;
    const options = this._slotOptions(item);
    return html`
      <div class="picker">
        <div class="picker-actions">
          <button
            ?disabled=${this._locked(item)}
            @click=${() => this._update(item, { allowedSlots: null })}
          >
            Any eligible slot
          </button>
          ${item.slotId
            ? html`
                <button
                  ?disabled=${this._locked(item)}
                  @click=${() => this._update(item, { allowedSlots: [item.slotId!] })}
                >
                  Only ${item.slotId}
                </button>
              `
            : nothing}
        </div>
        <div class="slot-list">
          ${options.length === 0
            ? html`<div class="empty">No fleet slots loaded yet</div>`
            : options.map((slot) => {
                const disabled = this._slotDisabled(slot, item);
                return html`
                  <label class="slot-choice ${disabled ? 'disabled' : ''}">
                    <input
                      type="checkbox"
                      .checked=${this._slotChecked(item, slot.slot)}
                      ?disabled=${this._locked(item) || disabled}
                      @change=${(event: Event) =>
                        this._toggleSlot(
                          item,
                          slot.slot,
                          (event.target as HTMLInputElement).checked,
                        )}
                    />
                    <span>
                      <span class="slot-name">${slot.slot}</span>
                      <span class="slot-meta">${this._slotMeta(slot, item)}</span>
                    </span>
                  </label>
                `;
              })}
        </div>
      </div>
    `;
  }

  private async _reorder(targetId: string): Promise<void> {
    if (!this._dragId || this._dragId === targetId) return;
    const next = [...this._rows];
    const from = next.findIndex((item) => item.id === this._dragId);
    const to = next.findIndex((item) => item.id === targetId);
    if (from < 0 || to < 0) return;
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    this._error = '';
    try {
      this._requireCurrentQueue();
      await gateway.request<DispatchQueueReorderResult>(Methods.DISPATCH_QUEUE_REORDER, {
        itemIds: next.map((item) => item.id),
      });
    } catch (error) {
      this._error = error instanceof Error ? error.message : String(error);
    } finally {
      this._dragId = '';
    }
  }

  /** One line in every state, an empty one too, so a row that starts keeps its height. */
  private _renderState(item: QueueItem) {
    if (isQueueItemStarting(item))
      return html`<span class="meta starting" data-testid="queue-starting">Starting...</span>`;
    const blocker = queueBlocker(item, this._slots);
    return blocker
      ? html`<span class="meta warn" data-testid="queue-waiting" title=${blocker}>${blocker}</span>`
      : html`<span class="meta" aria-hidden="true">&nbsp;</span>`;
  }

  private _renderRow(item: QueueItem) {
    return html`
      <div
        class="row ${this._dragId === item.id ? 'dragging' : ''}"
        data-testid="queue-row"
        data-item-id=${item.id}
        @click=${(event: MouseEvent) => this._openFromRow(event, item)}
        .draggable=${!this._locked(item)}
        @dragstart=${() => {
          this._dragId = item.id;
        }}
        @dragend=${() => {
          this._dragId = '';
        }}
        @dragover=${(event: DragEvent) => event.preventDefault()}
        @drop=${(event: DragEvent) => {
          event.preventDefault();
          this._reorder(item.id);
        }}
      >
        <span class="handle" title="Drag to reorder">≡</span>
        <div class="main">
          <span class="label">${queueItemLabel(item)}</span>
          ${this._renderBadges(item)}
          <span class="meta"
            >${item.ticketOrPr}${item.prepareProfile ? ` · prep:${item.prepareProfile}` : ''}${item
              .evalCell?.capGroupId
              ? ` · ${item.evalCell.capGroupId}`
              : ''}</span
          >
          ${graphContext(item, this._backlogItems, this._workGraphs)
            ? html`<span class="meta graph"
                >${graphContext(item, this._backlogItems, this._workGraphs)}</span
              >`
            : nothing}
          ${this._isOrphan(item)
            ? html`<span class="meta warn"
                >orphaned backlog link — remove to discard stale queue row</span
              >`
            : nothing}
          ${this._renderState(item)}
        </div>
        ${this._renderSlotControl(item)}
        <input
          class="priority"
          type="number"
          min=${queueItemMinPriority(item)}
          .value=${String(item.priority)}
          ?disabled=${this._locked(item)}
          @change=${(event: Event) =>
            this._update(item, {
              priority: Number((event.target as HTMLInputElement).value),
            })}
        />
        <button
          title=${this.readonly ? 'Show this item' : 'Edit this item'}
          aria-label=${`${this.readonly ? 'View' : 'Edit'} ${queueItemLabel(item)}`}
          data-testid="queue-edit"
          @click=${() => {
            this._editorItemId = item.id;
          }}
        >
          ${this.readonly ? 'View' : 'Edit'}
        </button>
        <button
          title="Remove from queue"
          ?disabled=${this._locked(item)}
          @click=${() => this._remove(item)}
        >
          x
        </button>
        ${this._renderSlotPickerDetails(item)}
      </div>
    `;
  }

  render() {
    const rows = [...this._rows].sort(
      (a, b) => a.priority - b.priority || a.createdAt.localeCompare(b.createdAt),
    );
    const minimized = queueMinimized(this.compact, rows.length, this._minimizeChoice);
    const toggle = () => {
      this._minimizeChoice = !minimized;
    };
    return html`
      <section class="queue-shell">
        <div class="queue-head">
          <span class="title">${this.panelTitle}</span>
          ${minimized ? nothing : html`<span class="count">${rows.length} upcoming</span>`}
          ${this.compact && rows.length > 0
            ? renderQueueToggle(minimized, this.panelTitle, toggle)
            : nothing}
        </div>
        ${!this.readonly && heldDataIsSaved(this._queueQuery.state)
          ? html`<p data-testid="queue-stale">
              Saved queue, ${sourceObservationAge(this._queueQuery.state.observedAt)}. Actions wait
              for a current read.
            </p>`
          : nothing}
        ${!this.readonly && this._queueQuery.state.error
          ? html`<div class="error" data-testid="queue-read-error">
              ${this._queueQuery.state.error.message}<button
                @click=${() => this._queueQuery.retry()}
              >
                Retry
              </button>
            </div>`
          : nothing}
        ${this._error ? html`<div class="error" role="alert">${this._error}</div>` : nothing}
        ${this._notice
          ? html`<div class="empty" role="status" data-testid="queue-notice">${this._notice}</div>`
          : nothing}
        ${rows.length === 0
          ? html`<div class="empty">No queued work</div>`
          : minimized
            ? renderQueueSummary(queueSummary(rows, this._slots), toggle)
            : html` <div class="rows">${rows.map((item) => this._renderRow(item))}</div> `}
        ${this._renderEditor()}
      </section>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'dispatch-queue-panel': DispatchQueuePanel;
  }
}
