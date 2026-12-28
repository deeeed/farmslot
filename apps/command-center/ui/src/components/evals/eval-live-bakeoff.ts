import { css, html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  clearEvalComparison,
  EVAL_BENCH_COMPARE,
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
  type ViewStateField,
  viewTextField,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import '../runs/run-detail.js';
import './eval-live-comparison.js';

import { getResourceCache } from '../../resource-cache.js';
import { activeRunsQuery, getState, runHistoryQuery, subscribe } from '../../state.js';
import { buildHash, hashRoute, parseHashRoute } from '../../utils/url-state.js';
import { ViewStateController } from '../../utils/view-state.js';
import { runInventoryHashFromDetail } from '../runs/run-detail-url-state.js';
import { evalRunBadgeStyles, renderEvalIdentity } from '../shared/eval-run-badge.js';
import { heldDataIsSaved, ResourceQueryController } from '../shared/resource-query-controller.js';

import { EvalComparePicks, evalComparePickStyles } from './eval-compare-picks.js';
import { datasetStyles } from './eval-dataset-styles.js';
import { evalFilterBarStyles, renderEvalFilterBar } from './eval-filter-bar.js';
import { EvalSplitController, evalSplitStyles } from './eval-split-panel.js';
import { EvalStickyController, evalStickyStyles } from './eval-sticky.js';
import { EvalTrialScope, evalTrialScopeStyles } from './eval-trial-scope.js';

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

const RUN = viewTextField('run');
/** The open run, under the parameter run detail knows. Older links name it as a held candidate. */
const OPEN_RUN: ViewStateField<string> = {
  key: RUN.key,
  read: (params) => RUN.read(params) || EVAL_DATASET_VIEW.hold.read(params),
  write: (params, runId) => {
    // The step, files and evidence picked in one run mean nothing in the next, or in the list.
    const kept = parseHashRoute(runInventoryHashFromDetail(buildHash('evals', params))).params;
    for (const key of [...params.keys()]) if (!kept.has(key)) params.delete(key);
    EVAL_DATASET_VIEW.hold.write(params, '');
    RUN.write(params, runId);
  },
};

/** The detail that shows several trials instead of one run. */
const COMPARISON = 'comparison';

@customElement('eval-live-bakeoff')
export class EvalLiveBakeoff extends LitElement {
  @state() private observation = getState().runsObservation;
  private readonly view = new ViewStateController(this).state;
  private readonly split = new EvalSplitController(this, {
    selected: () => this.inspecting || (this.comparing ? COMPARISON : ''),
    close: () =>
      this.view.update((values) => {
        values.set(OPEN_RUN, '');
        clearEvalComparison(values);
      }, 'replace'),
    wide: () => this.comparing,
  });
  private readonly scope = new EvalTrialScope(this, this.view);
  private readonly sticky = new EvalStickyController(this);
  private readonly picks = new EvalComparePicks(this.view);
  private get inspecting() {
    return this.view.get(OPEN_RUN);
  }
  private get comparing() {
    return !this.inspecting && this.view.get(EVAL_BENCH_COMPARE).length > 0;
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
    if (this.inspecting === runId) this.split.close();
    else
      this.view.update((values) => {
        clearEvalComparison(values);
        values.set(OPEN_RUN, runId);
      }, 'push');
  }
  private get held() {
    return this.observation.data?.runs.some(
      (run) => run.id === this.inspecting && run.completionPolicy === 'hold-for-promotion',
    );
  }
  protected override willUpdate() {
    this.detail.setQuery(
      this.held ? resourceQuery(Methods.RUN_GET, { runId: this.inspecting }) : undefined,
    );
  }
  private openButton(run: RunListRow, label: string) {
    return html`<button
      class="case"
      data-testid="eval-open-trial"
      data-row-id=${run.id}
      aria-expanded=${this.inspecting === run.id}
      @click=${() => this.inspect(run.id)}
    >
      ${label}
    </button>`;
  }
  private cardClass(run: RunListRow) {
    return `eval-panel eval-open-card ${this.inspecting === run.id ? 'selected' : ''}`;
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
    return html`<article class=${this.cardClass(run)} data-testid="eval-live-trial">
      <div class="eval-panel-head">
        ${this.openButton(run, view?.trialLabel || view?.arm || run.variant || run.id.slice(0, 8))}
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
      <small>Run ${run.id.slice(0, 8)}</small>
      <div class="bar">${this.picks.button(run, this.observation.data?.runs ?? [])}</div>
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
    return html`<article class=${this.cardClass(run)} data-testid="eval-live-hold">
      <div class="eval-panel-head">
        ${this.openButton(run, run.variant || metrics.actualModel || metrics.model || run.id)}
        <span class="badge">${run.completionPolicy}</span>
      </div>
      <p>
        ${[metrics.runner, metrics.actualModel ?? metrics.model, run.slotId]
          .filter(Boolean)
          .join(' · ')}
      </p>
      <strong>${run.status}</strong> ·
      ${run.prNumber ? `Published PR #${run.prNumber}` : 'No PR recorded'} ${this.usage(run)}
      <small>Run ${run.id.slice(0, 8)}</small>
    </article>`;
  }
  /**
   * Run detail writes its artifact and evidence choices as links to the run's own page, some without
   * a navigation. The page then has to follow, or Evals would stay shown under another address.
   */
  private readonly followRunLink = {
    // Some of its viewers stop their clicks, so these are seen on the way in.
    capture: true,
    handleEvent: () => {
      const runId = this.inspecting;
      requestAnimationFrame(() => {
        if (this.isConnected && hashRoute() === `run/${runId}`)
          window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
    },
  };
  private runPanel() {
    return html`<div
      class="run-panel"
      @click=${this.followRunLink}
      @input=${this.followRunLink}
      @keydown=${this.followRunLink}
    >
      ${this.held ? html`<div class="eval-panel">${this.receipt()}</div>` : nothing}
      <run-detail .runId=${this.inspecting} embedded></run-detail>
    </div>`;
  }
  override render() {
    return this.split.render({
      testId: 'eval-live-layout',
      label: this.comparing ? 'Comparison' : 'Trial',
      list: html`<div class="eval-cockpit eval-scroll">${this.list()}</div>`,
      detail: () =>
        this.comparing
          ? html`<eval-live-comparison
              .runs=${this.observation.data?.runs ?? []}
            ></eval-live-comparison>`
          : this.runPanel(),
      runIds: this.comparing ? this.view.get(EVAL_BENCH_COMPARE) : [this.inspecting],
    });
  }
  private list() {
    const { error, data, status } = this.observation;
    const runs = this.scope.narrow(data?.runs);
    const listed = evalRunGroups(runs).flatMap((group) => group.runs);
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
      ${listed.length || this.scope.active
        ? renderEvalFilterBar({
            view: this.view,
            groups: evalLiveFilterGroups(listed, this.view),
            placeholder: 'Case, PR, ticket, repo, trial, model, runner or recipes',
            shown: matching.length,
            total: listed.length,
            noun: 'trials',
            extra: this.scope.render(listed.length),
          })
        : nothing}
      ${!listed.length && status === 'ready' && !this.scope.active
        ? html`<section class="eval-panel">No active or recent eval trials.</section>`
        : nothing}
      ${evalRunGroups(matching).map((group) => this.group(group))}
      ${this.picks.bar(this.observation.data?.runs ?? [])}`;
  }
  static override styles = [
    datasetStyles,
    evalRunBadgeStyles,
    evalFilterBarStyles,
    evalStickyStyles,
    evalTrialScopeStyles,
    evalSplitStyles,
    evalComparePickStyles,
    css`
      .run-panel {
        display: flex;
        flex-direction: column;
        height: 100%;
      }
      run-detail {
        flex: 1;
        min-height: 0;
      }
    `,
  ];
}
