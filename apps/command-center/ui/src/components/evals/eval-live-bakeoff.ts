import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  EVAL_DATASET_VIEW,
  evalFixRoundsLabel,
  evalGroupIdentityView,
  evalLiveFilterGroups,
  evalRunFixRounds,
  type EvalRunGroup,
  evalRunGroups,
  evalRunIdentityView,
  filterEvalRuns,
  Methods,
  runDisplayTitle,
  type RunGetResult,
  type RunListRow,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { getResourceCache } from '../../resource-cache.js';
import { activeRunsQuery, getState, runHistoryQuery, subscribe } from '../../state.js';
import { ViewStateController } from '../../utils/view-state.js';
import { evalRunBadgeStyles, renderEvalIdentity } from '../shared/eval-run-badge.js';
import { heldDataIsSaved, ResourceQueryController } from '../shared/resource-query-controller.js';

import { datasetStyles } from './eval-dataset-styles.js';
import { evalFilterBarStyles, renderEvalFilterBar } from './eval-filter-bar.js';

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
  private usage({ metrics }: RunListRow) {
    return html`<p>
      ${metrics.sessionTurns ?? '—'} turns ·
      ${metrics.durationMs == null ? '—' : (metrics.durationMs / 60000).toFixed(1)} min ·
      ${metrics.costEstimate == null ? 'Unmetered' : `Est. $${metrics.costEstimate.toFixed(4)}`}
    </p>`;
  }
  /** One trial: which arm it is, how far it is and the fix round it is in. */
  private trial(run: RunListRow) {
    const { metrics } = run;
    const view = evalRunIdentityView(run);
    const rounds = evalRunFixRounds(run);
    return html`<article class="eval-panel" data-testid="eval-live-trial">
      <div class="eval-panel-head">
        <strong>${view?.trialLabel || view?.arm || run.variant || run.id.slice(0, 8)}</strong>
        <span class="status-pill ${run.status}">${run.status}</span>
      </div>
      <p>
        ${[metrics.runner, metrics.actualModel ?? metrics.model, run.slotId]
          .filter(Boolean)
          .join(' · ')}
      </p>
      ${view?.trialLabel && view.arm ? html`<span class="badge">${view.arm}</span>` : nothing}
      ${rounds
        ? html`<span class="badge" data-testid="eval-fix-rounds"
            >${evalFixRoundsLabel(rounds)}</span
          >`
        : nothing}
      ${this.usage(run)}
      <a href=${`#run/${encodeURIComponent(run.id)}`}>Run ${run.id.slice(0, 8)}</a>
    </article>`;
  }
  private group({ kind, runs, active }: EvalRunGroup<RunListRow>) {
    const [first] = runs;
    const identity = evalGroupIdentityView(first);
    const count = `${runs.length} ${kind === 'trial' ? 'trial' : 'candidate'}${runs.length === 1 ? '' : 's'}`;
    return html`<section data-testid="eval-live-group" data-kind=${kind}>
      <h3>
        ${kind === 'trial'
          ? runDisplayTitle(first).title
          : `${first.ticketOrPr} · ${first.project} · ${first.flowType}`}
      </h3>
      ${identity ? renderEvalIdentity(identity, true) : nothing}
      <p>
        ${count}, ${active} active ·
        <a href=${`#family/${encodeURIComponent(first.familyId)}`}>Open family</a>
      </p>
      <div class="cards">
        ${runs.map((run) => (kind === 'trial' ? this.trial(run) : this.card(run)))}
      </div>
    </section>`;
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
      ${run.prNumber ? `Published PR #${run.prNumber}` : 'No PR recorded'} ${this.usage(run)}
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
    const listed = evalRunGroups(data?.runs ?? []).flatMap((group) => group.runs);
    const matching = filterEvalRuns(listed, this.view);
    return html`<div class="eval-panel-head">
        <div>
          <p>
            Eval trials by experiment, then ticket bake-offs held for promotion. Active groups come
            first.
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
      ${listed.length
        ? renderEvalFilterBar({
            view: this.view,
            groups: evalLiveFilterGroups(listed, this.view),
            placeholder: 'Case, PR, ticket, repo, trial, model, runner or recipes',
            shown: matching.length,
            total: listed.length,
            noun: 'trials',
          })
        : nothing}
      ${!listed.length && status === 'ready'
        ? html`<section class="eval-panel">No active or recent eval trials.</section>`
        : nothing}
      ${evalRunGroups(matching).map((group) => this.group(group))}`;
  }
  static override styles = [datasetStyles, evalRunBadgeStyles, evalFilterBarStyles];
}
