import { html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, query, state } from 'lit/decorators.js';

import type {
  DispatchQueueUpdateResult,
  QueueItem,
  SlotStatus,
  SourceSelection,
} from '@farmslot/protocol';
import type { ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import '../shared/review-dispatch-picker.js';
import '../shared/slot-choice-list.js';
import '../shared/source-status-panel.js';

import { backlogItemHref } from '../backlog/backlog-panel-model.js';
import { renderChoiceButtons } from '../shared/planning-choice-buttons.js';
import type { SlotChoiceChangeDetail } from '../shared/slot-choice-list.js';

import { queueItemLabel } from './dispatch-queue-panel-model.js';
import {
  canStartFreshChain,
  type QueuedColdLineages,
  type QueueItemDraft,
  queueItemDraft,
  queueItemDraftErrors,
  queueItemFacts,
  queueItemHasReviewPlan,
  queueItemLock,
  queueItemMinPriority,
  type QueueItemPatch,
  queueItemPatch,
  queueItemPlacementLock,
  queueItemReviewPicker,
  queueItemReviews,
  queueItemRevision,
  queueItemSlotOptions,
} from './queue-item-edit-model.js';
import { queueItemEditorStyles } from './queue-item-editor-styles.js';

/** Shows one queued item and edits what the queue can change without queuing it again. */
@customElement('queue-item-editor')
export class QueueItemEditor extends LitElement {
  /** The row as the gateway has it now; undefined once it leaves the queue. */
  @property({ attribute: false }) item?: QueueItem;
  @property({ attribute: false }) slots: readonly SlotStatus[] = [];
  /** The panel only shows its rows. */
  @property({ type: Boolean }) readonly = false;
  @property({ type: Boolean }) orphaned = false;
  /** False while the queue on screen is a saved copy: nothing is saved over it. */
  @property({ type: Boolean }) ready = false;
  @property({ attribute: false }) save?: (
    item: QueueItem,
    patch: QueueItemPatch,
  ) => Promise<DispatchQueueUpdateResult>;

  /** The row the draft started from. */
  @state() private base?: QueueItem;
  @state() private draft?: QueueItemDraft;
  @state() private busy = false;
  @state() private error = '';
  @state() private sourceRefusal = '';
  @state() private planProblem = '';
  private reviewPicker?: ReviewDispatchViewModel;
  private coldLineages: QueuedColdLineages = new Map();
  @query('dialog') private dialog!: HTMLDialogElement;

  static styles = queueItemEditorStyles;

  protected override willUpdate(changed: PropertyValues<this>): void {
    if (!changed.has('item') || !this.item || this.busy) return;
    // An unedited form follows the gateway; an edited one keeps its draft and says so.
    if (!this.base || (this.moved && !this.dirty)) this.load(this.item);
  }

  protected override firstUpdated(): void {
    this.dialog.showModal();
  }

  private load(item: QueueItem): void {
    this.base = item;
    this.draft = queueItemDraft(item);
    const { picker, cold, problem } = queueItemReviewPicker(item);
    this.reviewPicker = picker;
    this.coldLineages = cold;
    this.planProblem = problem;
    this.error = '';
  }

  private get moved(): boolean {
    return Boolean(
      this.item && this.base && queueItemRevision(this.item) !== queueItemRevision(this.base),
    );
  }

  private get dirty(): boolean {
    return Boolean(
      this.base && this.draft && Object.keys(queueItemPatch(this.base, this.draft)).length,
    );
  }

  private change(patch: Partial<QueueItemDraft>): void {
    if (this.draft) this.draft = { ...this.draft, ...patch };
    this.error = '';
  }

  private close(): void {
    this.dialog.close();
    this.dispatchEvent(new CustomEvent('dismiss'));
  }

  private async submit(event: Event): Promise<void> {
    event.preventDefault();
    const { base, draft, save } = this;
    if (!base || !draft || !save || this.blocked()) return;
    this.busy = true;
    this.error = '';
    try {
      await save(base, queueItemPatch(base, draft));
      // Closed while saving, the panel may already show another item.
      if (this.isConnected) this.close();
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      if (!this.isConnected)
        this.dispatchEvent(new CustomEvent<string>('save-refused', { detail: this.error }));
    } finally {
      this.busy = false;
    }
  }

  private problems(): string[] {
    const { base, draft } = this;
    if (!base || !draft) return [];
    return [
      ...queueItemDraftErrors(base, draft),
      ...(draft.reviews ? (this.reviewPicker?.errors ?? []) : []),
      // Unchanged selections are not sent, so facts that are still loading do not hold up the rest.
      ...(this.sourceRefusal && queueItemPatch(base, draft).sourceSelections
        ? [this.sourceRefusal]
        : []),
    ];
  }

  private blocked(): boolean {
    return (
      this.busy ||
      this.readonly ||
      !this.ready ||
      Boolean(queueItemLock(this.item, this.orphaned)) ||
      this.moved ||
      !this.dirty ||
      this.problems().length > 0
    );
  }

  private reviewsChanged(): void {
    if (this.reviewPicker)
      this.change({ reviews: queueItemReviews(this.reviewPicker, this.coldLineages) });
  }

  private renderPlacement(item: QueueItem, draft: QueueItemDraft, disabled: boolean) {
    const lock = queueItemPlacementLock(item);
    if (lock)
      return html`<section>
        <h3>Slots</h3>
        <p data-testid="queue-edit-placement-lock">${lock}</p>
      </section>`;
    const selected = draft.slotId ? [draft.slotId] : [];
    const options = queueItemSlotOptions(item, this.slots, [...draft.allowedSlots, ...selected]);
    return html`<section>
      <h3>Allowed slots</h3>
      <slot-choice-list
        data-testid="queue-edit-slots"
        .project=${item.project}
        .options=${options}
        .selectedSlots=${draft.allowedSlots}
        .disabled=${disabled}
        @slot-choice-change=${(event: CustomEvent<SlotChoiceChangeDetail>) => {
          if (!disabled) this.change({ allowedSlots: event.detail.allowedSlots ?? [] });
        }}
      ></slot-choice-list>
      <h3>Pinned slot</h3>
      ${renderChoiceButtons({
        options: ['', ...options.map((option) => option.slotId)],
        labels: { '': 'Not pinned' },
        value: draft.slotId,
        ariaLabel: 'Pinned slot',
        keys: true,
        testId: 'queue-edit-pin',
        unavailable: options.filter((option) => option.disabled).map((option) => option.slotId),
        disabled,
        onSelect: (slotId) => this.change({ slotId }),
      })}
      <p>A pinned item waits for that slot only.</p>
    </section>`;
  }

  private renderReviews(item: QueueItem, draft: QueueItemDraft, disabled: boolean) {
    return html`${canStartFreshChain(item)
      ? html`<label class="check"
          ><input
            type="checkbox"
            data-testid="queue-edit-fresh-chain"
            .checked=${draft.freshChain}
            ?disabled=${disabled}
            @change=${(event: Event) =>
              this.change({ freshChain: (event.target as HTMLInputElement).checked })}
          />Start a fresh review chain, without the earlier review</label
        >`
      : nothing}
    ${queueItemHasReviewPlan(item)
      ? html`<section data-testid="queue-edit-reviews">
          <h3>Publication reviews</h3>
          ${this.planProblem
            ? html`<p class="warn" data-testid="queue-edit-plan-problem">
                  The queued plan cannot run as it is: ${this.planProblem}. Add reviews to replace
                  it, or drop it.
                </p>
                <div>
                  <button
                    type="button"
                    data-testid="queue-edit-plan-drop"
                    ?disabled=${disabled}
                    @click=${() => this.reviewsChanged()}
                  >
                    Drop the plan
                  </button>
                </div>`
            : nothing}
          <review-dispatch-picker
            .viewModel=${this.reviewPicker}
            review
            compact
            .disabled=${disabled}
            @review-dispatch-status-change=${() => this.reviewsChanged()}
          ></review-dispatch-picker>
        </section>`
      : nothing}`;
  }

  private renderFixed(item: QueueItem) {
    const steps = item.devChecklist ?? [];
    return html`<section data-testid="queue-edit-facts">
      <h3>Fixed when queued</h3>
      <dl>
        ${queueItemFacts(item).map(
          ([label, value]) =>
            html`<dt>${label}</dt>
              <dd>${value}</dd>`,
        )}
      </dl>
      ${item.initialContext || steps.length
        ? html`<details>
            <summary>Instructions</summary>
            ${item.initialContext ? html`<pre>${item.initialContext}</pre>` : nothing}
            ${steps.length
              ? html`<pre>${steps.map((step) => `- ${step}`).join('\n')}</pre>`
              : nothing}
          </details>`
        : nothing}
      <p>To change any of these, remove the item and dispatch it again.</p>
      ${item.backlogItemId && !this.orphaned
        ? html`<p>
            Edits here apply to this queued dispatch only.
            <a
              data-testid="queue-edit-backlog"
              href=${backlogItemHref(item.backlogItemId)}
              @click=${() => this.close()}
              >Open its backlog item</a
            >
          </p>`
        : nothing}
    </section>`;
  }

  private renderFooter(item: QueueItem) {
    const lock = queueItemLock(this.item, this.orphaned);
    const waiting = this.ready ? '' : 'Saved queue. Wait for a current read before saving.';
    const problem = this.error || (this.dirty ? this.problems().join(' ') : '');
    return html`<footer>
      ${lock || waiting
        ? html`<p class="warn" role="status" data-testid="queue-edit-lock">${lock || waiting}</p>`
        : this.moved && !this.busy
          ? html`<p class="warn" role="alert" data-testid="queue-edit-moved">
                This item changed while you were editing it.
              </p>
              <button
                type="button"
                data-testid="queue-edit-reload"
                @click=${() => this.load(this.item ?? item)}
              >
                Load current values
              </button>`
          : problem
            ? html`<p class="error" role="alert" data-testid="queue-edit-error">${problem}</p>`
            : nothing}
      <button type="button" data-testid="queue-edit-cancel" @click=${() => this.close()}>
        ${this.readonly || lock ? 'Close' : 'Cancel'}
      </button>
      ${this.readonly || lock
        ? nothing
        : html`<button
            type="submit"
            class="primary"
            data-testid="queue-edit-save"
            ?disabled=${this.blocked()}
          >
            ${this.busy ? 'Saving…' : 'Save'}
          </button>`}
    </footer>`;
  }

  override render() {
    const { base: item, draft } = this;
    if (!item || !draft) return html`<dialog aria-label="Queued item"></dialog>`;
    const disabled =
      this.readonly || this.busy || !this.ready || Boolean(queueItemLock(this.item, this.orphaned));
    const restore = item.kind === 'restore' || item.queueKind === 'restore';
    return html`<dialog
      aria-label="Queued item"
      data-testid="queue-item-editor"
      @cancel=${(event: Event) => {
        event.preventDefault();
        this.close();
      }}
      @click=${(event: MouseEvent) => {
        // Only the backdrop has the dialog itself as its target. It never throws edits away.
        if (event.target === this.dialog && !this.dirty) this.close();
      }}
    >
      <form novalidate @submit=${(event: Event) => void this.submit(event)}>
        <header>
          <h2>${queueItemLabel(item)}</h2>
        </header>
        <div class="body">
          <div class="pair">
            <label
              >Label<input
                autofocus
                data-testid="queue-edit-label"
                placeholder=${`${item.flowType} ${item.ticketOrPr}`}
                .value=${draft.label}
                ?disabled=${disabled}
                @input=${(event: Event) =>
                  this.change({ label: (event.target as HTMLInputElement).value })}
            /></label>
            <label title="Lower runs first"
              >Priority<input
                type="number"
                min=${queueItemMinPriority(item)}
                step="1"
                data-testid="queue-edit-priority"
                .value=${draft.priority}
                ?disabled=${disabled}
                @input=${(event: Event) =>
                  this.change({ priority: (event.target as HTMLInputElement).value })}
            /></label>
          </div>
          ${this.renderPlacement(item, draft, disabled)}
          ${this.renderReviews(item, draft, disabled)}
          ${restore
            ? nothing
            : html`<source-status-panel
                ?inert=${disabled}
                .context=${{ actions: [], selections: draft.sourceSelections }}
                @source-selection-state=${(event: CustomEvent<{ refusal?: string }>) => {
                  this.sourceRefusal = event.detail.refusal ?? '';
                }}
                @source-selections-change=${(
                  event: CustomEvent<{ selections: SourceSelection[] }>,
                ) => {
                  this.change({ sourceSelections: event.detail.selections });
                }}
              ></source-status-panel>`}
          ${this.renderFixed(item)}
        </div>
        ${this.renderFooter(item)}
      </form>
    </dialog>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'queue-item-editor': QueueItemEditor;
  }
}
