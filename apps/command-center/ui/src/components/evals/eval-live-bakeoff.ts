import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import { EVAL_DATASET_VIEW, Methods, type RunGetResult, type RunListRow } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { getResourceCache } from '../../resource-cache.js';
import { activeRunsQuery, getState, runHistoryQuery, subscribe } from '../../state.js';
import { ViewStateController } from '../../utils/view-state.js';
import { heldDataIsSaved, ResourceQueryController } from '../shared/resource-query-controller.js';

import { liveFamilies } from './eval-dataset-model.js';
import { datasetStyles } from './eval-dataset-styles.js';

function frozenHead({ run }: RunGetResult) {
  for (const step of run.steps) {
    const receipt: unknown = step.outputs?.heldCandidate;
    if (
      receipt &&
      typeof receipt === 'object' &&
      'headSha' in receipt &&
      typeof receipt.headSha === 'string'
    )
      return receipt.headSha;
  }
  return null;
}

@customElement('eval-live-bakeoff')
export class EvalLiveBakeoff extends LitElement {
  @state() private observation = getState().runsObservation;
  private readonly view = new ViewStateController(this).state;
  private get inspecting() {
    return this.view.get(EVAL_DATASET_VIEW.hold);
  }
  private readonly detail = new ResourceQueryController<RunGetResult>(this);
  private unsub?: () => void;
  override connectedCallback() {
    super.connectedCallback();
    this.observation = getState().runsObservation;
    this.unsub = subscribe(({ runsObservation }) => (this.observation = runsObservation));
  }
  override disconnectedCallback() {
    this.unsub?.();
    super.disconnectedCallback();
  }
  private inspect(runId: string) {
    this.view.set(EVAL_DATASET_VIEW.hold, this.inspecting === runId ? '' : runId);
  }
  protected override willUpdate() {
    const runId = this.inspecting;
    const current =
      runId &&
      this.observation.data?.runs.some(
        (run) => run.id === runId && run.completionPolicy === 'hold-for-promotion',
      );
    this.detail.setQuery(current ? resourceQuery(Methods.RUN_GET, { runId }) : undefined);
  }
  private receipt() {
    const { data, error } = this.detail.state;
    if (error) return html`<p role="alert">${error.message}</p>`;
    if (!data) return html`<p role="status">Reading run…</p>`;
    const head = frozenHead(data);
    return head
      ? html`<p>Frozen commit <code>${head}</code></p>`
      : html`<p>No frozen commit recorded.</p>`;
  }
  private card(run: RunListRow) {
    const { metrics } = run;
    const selected = this.inspecting === run.id;
    return html`<article class="eval-panel">
      <div class="eval-panel-head">
        <strong>${run.variant || metrics.actualModel || metrics.model || run.id}</strong
        ><span class="badge">${run.completionPolicy}</span>
      </div>
      <p>
        ${[metrics.runner, metrics.actualModel ?? metrics.model, run.slotId]
          .filter(Boolean)
          .join(' · ')}
      </p>
      <strong>${run.status}</strong> ·
      ${run.prNumber ? `Published PR #${run.prNumber}` : 'No PR recorded'}
      <p>
        ${metrics.sessionTurns ?? '—'} turns ·
        ${metrics.durationMs == null ? '—' : (metrics.durationMs / 60000).toFixed(1)} min ·
        ${metrics.costEstimate == null ? 'Unmetered' : `Est. $${metrics.costEstimate.toFixed(4)}`}
      </p>
      <div class="eval-panel-head">
        <a href=${`#run/${encodeURIComponent(run.id)}`}>Run ${run.id.slice(0, 8)}</a>
        <button class="eval-button" aria-expanded=${selected} @click=${() => this.inspect(run.id)}>
          Inspect hold
        </button>
      </div>
      ${selected ? this.receipt() : nothing}
    </article>`;
  }
  override render() {
    const { error, data, status } = this.observation;
    const families = liveFamilies(data?.runs ?? []);
    return html`<div class="eval-panel-head">
        <div>
          <h2>Live ticket bake-off</h2>
          <p>
            Active and recent held-policy runs by ticket and family. A hold does not publish a PR.
            Inspect the run to verify a frozen commit.
          </p>
        </div>
        <button
          class="eval-button"
          @click=${() => {
            const cache = getResourceCache();
            void cache?.retry(activeRunsQuery);
            void cache?.retry(runHistoryQuery);
            void this.detail.retry();
          }}
        >
          Refresh runs
        </button>
      </div>
      ${error ? html`<p role="alert">${error.message}</p>` : nothing}
      ${(!data || heldDataIsSaved(this.observation)) && !error
        ? html`<p role="status">${data ? 'Showing saved runs' : 'Reading runs…'}</p>`
        : nothing}
      ${!families.length && status === 'ready'
        ? html`<section class="eval-panel">
            No active or recent runs with hold-for-promotion.
          </section>`
        : nothing}
      ${families.map(
        (group) =>
          html`<section>
            <h3>${group[0].ticketOrPr} · ${group[0].project} · ${group[0].flowType}</h3>
            <p>Family ${group[0].familyId} · ${group.length} candidates</p>
            <div class="cards">${group.map((run) => this.card(run))}</div>
          </section>`,
      )}`;
  }
  static override styles = datasetStyles;
}
