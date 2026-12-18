import { html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type {
  NodeFailurePolicy,
  WorkGraphExecutionPolicy,
  WorkGraphGoalActivateResult,
  WorkGraphGoalConfigureResult,
  WorkGraphPauseResult,
  WorkGraphProjection,
} from '@farmslot/protocol';
import {
  Methods,
  parseWorkGraphGoalForm,
  WORK_GRAPH_GOAL_ACTIVATION_PHRASE,
  workGraphGoalActivationDigest,
  workGraphGoalControls,
  workGraphGoalFormFromPolicy,
  type WorkGraphGoalFormInput,
  workGraphGoalStatusView,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';

const FAILURE_POLICIES: readonly NodeFailurePolicy[] = ['isolate', 'skip-dependents', 'halt'];

const ROW = 'display:flex;flex-wrap:wrap;align-items:center;gap:6px;';
const FIELD = 'display:grid;gap:2px;font-size:11px;';

/**
 * ADR-078 AFK goal status and operator controls for the focused graph. Renders into the panel's
 * shadow root (light DOM) so it reuses the panel's badge, button and message styles. Activation
 * always sends the digest of the exact caps shown and the typed confirmation phrase.
 */
@customElement('work-graph-goal-bar')
export class WorkGraphGoalBar extends LitElement {
  @property({ attribute: false }) graph?: WorkGraphProjection;
  @property({ type: Boolean }) disabled = false;

  @state() private formOpen = false;
  @state() private form: WorkGraphGoalFormInput = workGraphGoalFormFromPolicy(undefined);
  @state() private typedPhrase = '';
  @state() private busy = false;
  @state() private error = '';
  @state() private notice = '';
  /** Last mutation result, shown until the cached graph list catches up with it. */
  @state() private result?: WorkGraphProjection;
  /** Digest the typed phrase was entered against; a new digest clears the phrase. */
  private phraseDigest = '';

  protected override createRenderRoot() {
    return this;
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    const previous = changed.get('graph');
    if (changed.has('graph') && previous?.graph.id !== this.graph?.graph.id) {
      this.result = undefined;
      this.formOpen = false;
      this.typedPhrase = '';
      this.error = '';
      this.notice = '';
    }
    const policy = this.policy;
    const digest = policy ? workGraphGoalActivationDigest(policy) : '';
    if (digest !== this.phraseDigest) {
      this.phraseDigest = digest;
      this.typedPhrase = '';
    }
  }

  private get projection(): WorkGraphProjection | undefined {
    const cached = this.graph;
    const latest = this.result;
    if (!latest || !cached || latest.graph.id !== cached.graph.id) return cached;
    return latest.graph.updatedAt > cached.graph.updatedAt ? latest : cached;
  }

  private get policy(): WorkGraphExecutionPolicy | undefined {
    return this.projection?.graph.executionPolicy;
  }

  private async mutate<T extends { graph: WorkGraphProjection }>(
    method:
      | typeof Methods.WORK_GRAPH_GOAL_CONFIGURE
      | typeof Methods.WORK_GRAPH_GOAL_ACTIVATE
      | typeof Methods.WORK_GRAPH_PAUSE,
    params: object,
    notice: string,
  ): Promise<void> {
    this.busy = true;
    this.error = '';
    this.notice = '';
    try {
      const result = await gateway.request<T>(method, params);
      this.result = result.graph;
      this.notice = notice;
    } catch (error) {
      // The gateway explains rejected caps, stale digests and authorization failures.
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = false;
    }
  }

  private async configure(): Promise<void> {
    const graphId = this.graph?.graph.id;
    if (!graphId) return;
    const parsed = parseWorkGraphGoalForm(graphId, this.form);
    if (!parsed.ok) {
      this.error = parsed.error;
      return;
    }
    await this.mutate<WorkGraphGoalConfigureResult>(
      Methods.WORK_GRAPH_GOAL_CONFIGURE,
      parsed.params,
      'Goal saved as a draft. Review the digest and type the phrase to activate it.',
    );
    if (!this.error) this.formOpen = false;
  }

  private async activate(policy: WorkGraphExecutionPolicy): Promise<void> {
    const graphId = this.graph?.graph.id;
    if (!graphId) return;
    await this.mutate<WorkGraphGoalActivateResult>(
      Methods.WORK_GRAPH_GOAL_ACTIVATE,
      {
        graphId,
        policyDigest: workGraphGoalActivationDigest(policy),
        typedPhrase: this.typedPhrase.trim(),
      },
      'AFK goal active.',
    );
    if (!this.error) this.typedPhrase = '';
  }

  private pause(): Promise<void> {
    const graphId = this.graph?.graph.id ?? '';
    return this.mutate<WorkGraphPauseResult>(
      Methods.WORK_GRAPH_PAUSE,
      { graphId },
      'Plan paused; the AFK goal holds until re-approved.',
    );
  }

  private patchForm(patch: Partial<WorkGraphGoalFormInput>): void {
    this.form = { ...this.form, ...patch };
    this.error = '';
  }

  private inputValue(event: Event): string {
    return event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement
      ? event.target.value
      : '';
  }

  private renderForm() {
    const locked = this.disabled || this.busy;
    return html`<form
      data-testid="work-graph-goal-form"
      style=${ROW}
      @submit=${(event: Event) => {
        event.preventDefault();
        void this.configure();
      }}
    >
      <label style=${FIELD}
        >Max slots<input
          data-testid="work-graph-goal-slots"
          type="number"
          min="1"
          max="8"
          .value=${this.form.maxConcurrentSlots}
          @input=${(event: Event) =>
            this.patchForm({ maxConcurrentSlots: this.inputValue(event) })}
      /></label>
      <label style=${FIELD}
        >On failure<select
          data-testid="work-graph-goal-on-failure"
          .value=${this.form.onFailure}
          @change=${(event: Event) => {
            const value = FAILURE_POLICIES.find((policy) => policy === this.inputValue(event));
            if (value) this.patchForm({ onFailure: value });
          }}
        >
          ${FAILURE_POLICIES.map((policy) => html`<option value=${policy}>${policy}</option>`)}
        </select></label
      >
      <label style=${FIELD}
        >Max spend (USD)<input
          data-testid="work-graph-goal-spend"
          type="number"
          min="0"
          step="0.01"
          placeholder="no cap"
          .value=${this.form.maxSpendUsd}
          @input=${(event: Event) => this.patchForm({ maxSpendUsd: this.inputValue(event) })}
      /></label>
      <label style=${FIELD}
        >Max duration (min)<input
          data-testid="work-graph-goal-duration"
          type="number"
          min="1"
          placeholder="no cap"
          .value=${this.form.maxDurationMin}
          @input=${(event: Event) => this.patchForm({ maxDurationMin: this.inputValue(event) })}
      /></label>
      <label style=${ROW + 'font-size:11px;'}
        ><input
          data-testid="work-graph-goal-graduate"
          type="checkbox"
          .checked=${this.form.graduateToLongTermPrMonitor}
          @change=${(event: Event) =>
            this.patchForm({
              graduateToLongTermPrMonitor:
                event.target instanceof HTMLInputElement && event.target.checked,
            })}
        />Graduate PRs to long-term monitor</label
      >
      <button
        class="primary-action"
        type="submit"
        data-testid="work-graph-goal-save"
        ?disabled=${locked}
      >
        Save draft
      </button>
      <button type="button" class="secondary-link" @click=${() => (this.formOpen = false)}>
        Cancel
      </button>
    </form>`;
  }

  private renderActivation(policy: WorkGraphExecutionPolicy) {
    const controls = workGraphGoalControls(policy, this.typedPhrase);
    if (!controls.canActivate) return nothing;
    const digest = workGraphGoalActivationDigest(policy);
    return html`<div style=${ROW} data-testid="work-graph-goal-activation">
      <span class="small"
        >Approve digest <code data-testid="work-graph-goal-digest">${digest}</code> by typing
        <code>${WORK_GRAPH_GOAL_ACTIVATION_PHRASE}</code></span
      >
      <input
        data-testid="work-graph-goal-phrase"
        aria-label="Activation phrase"
        autocomplete="off"
        .value=${this.typedPhrase}
        @input=${(event: Event) => {
          this.typedPhrase = this.inputValue(event);
        }}
      />
      <button
        class="primary-action"
        type="button"
        data-testid="work-graph-goal-activate"
        ?disabled=${this.disabled || this.busy || !controls.phraseMatches}
        @click=${() => void this.activate(policy)}
      >
        Activate goal
      </button>
    </div>`;
  }

  private renderStatus(policy: WorkGraphExecutionPolicy) {
    const view = workGraphGoalStatusView(policy);
    return html`<div style=${ROW} data-testid="work-graph-goal-status" data-state=${view.state}>
      <span
        class=${`badge ${view.state === 'active' ? 'running' : view.state === 'exhausted' ? 'failed' : 'pending'}`}
        >AFK goal: ${view.state}</span
      >
      <span class="badge" data-testid="work-graph-goal-slots-usage">${view.slots}</span>
      <span class="badge" data-testid="work-graph-goal-spend-usage">${view.spend}</span>
      <span class="badge" data-testid="work-graph-goal-duration-usage">${view.duration}</span>
      <span class="badge">on failure: ${view.onFailure}</span>
      ${view.hold
        ? html`<span class="small" data-testid="work-graph-goal-hold">${view.hold}</span>`
        : nothing}
      ${policy.held
        ? html`<span class="small" data-testid="work-graph-goal-held"
            >Approved caps still enforced: ${policy.held.caps.maxConcurrentSlots} slot(s) until this
            draft is approved.</span
          >`
        : nothing}
    </div>`;
  }

  override render() {
    if (!this.graph) return nothing;
    const policy = this.policy;
    return html`<div
      class="detail-card"
      data-testid="work-graph-goal-bar"
      style="display:grid;gap:6px;margin-top:8px;"
    >
      <div style=${ROW}>
        ${policy
          ? this.renderStatus(policy)
          : html`<span class="small" data-testid="work-graph-goal-none"
              >No AFK goal. Set slot and budget caps to let this graph run unattended.</span
            >`}
        <button
          type="button"
          class="secondary-link"
          data-testid="work-graph-goal-configure"
          ?disabled=${this.disabled || this.busy}
          @click=${() => {
            this.form = workGraphGoalFormFromPolicy(policy);
            this.formOpen = !this.formOpen;
          }}
        >
          ${policy ? 'Edit caps' : 'Configure AFK goal'}
        </button>
        ${workGraphGoalControls(policy).canPause
          ? html`<button
              type="button"
              class="secondary-link"
              data-testid="work-graph-goal-pause"
              ?disabled=${this.disabled || this.busy}
              @click=${() => void this.pause()}
            >
              Pause goal
            </button>`
          : nothing}
      </div>
      <span class="small"
        >Caps are admission limits: work already running finishes; new dispatches wait.</span
      >
      ${this.formOpen ? this.renderForm() : nothing}
      ${policy && !this.formOpen ? this.renderActivation(policy) : nothing}
      ${policy?.exhaustedReason
        ? html`<div class="config-error">${policy.exhaustedReason}</div>`
        : nothing}
      ${this.error
        ? html`<div class="config-error" data-testid="work-graph-goal-error">${this.error}</div>`
        : nothing}
      ${this.notice
        ? html`<div class="config-message" data-testid="work-graph-goal-notice">
            ${this.notice}
          </div>`
        : nothing}
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'work-graph-goal-bar': WorkGraphGoalBar;
  }
}
