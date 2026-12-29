import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  clearEvalComparison,
  EVAL_BENCH_COMPARE,
  evalFixRoundsLabel,
  evalGroupIdentityView,
  type EvalRelaunch,
  evalRunFixRounds,
  evalRunIdentityView,
  Methods,
  type RunGetResult,
  type RunListRow,
  setEvalGroupOpen,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import './eval-live-comparison.js';

import { getResourceCache } from '../../resource-cache.js';
import { activeRunsQuery, getState, runHistoryQuery, subscribe } from '../../state.js';
import { ViewStateController } from '../../utils/view-state.js';
import { evalRunBadgeStyles, renderEvalIdentity } from '../shared/eval-run-badge.js';
import { heldDataIsSaved, ResourceQueryController } from '../shared/resource-query-controller.js';
import { WindowedListController, windowedListStyles } from '../shared/windowed-list-controller.js';

import { evalArmBadgeStyles, renderEvalRunEngine } from './eval-arm-badges.js';
import { EvalComparePicks, evalComparePickStyles } from './eval-compare-picks.js';
import { datasetStyles } from './eval-dataset-styles.js';
import { evalFilterBarStyles, renderEvalFilterBar } from './eval-filter-bar.js';
import {
  evalLiveControlStyles,
  renderEvalLiveControls,
  renderEvalRelaunch,
} from './eval-live-controls.js';
import { EvalLiveListModel, type EvalLiveRow } from './eval-live-rows.js';
import { EVAL_OPEN_RUN } from './eval-open-run.js';
import { EvalRunPanel, evalRunPanelStyles } from './eval-run-panel.js';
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

const STARTED = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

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
        values.set(EVAL_OPEN_RUN, '');
        clearEvalComparison(values);
      }, 'replace'),
    wide: () => this.comparing,
    reveal: (id) => this.windowed.reveal(id),
  });
  private readonly scope = new EvalTrialScope(this, this.view);
  private readonly sticky = new EvalStickyController(this);
  private readonly picks = new EvalComparePicks(this.view);
  private readonly panel = new EvalRunPanel(this);
  private readonly model = new EvalLiveListModel();
  /** The run last opened: closing it gives its card the keyboard back, wherever the list is. */
  private inspected = '';
  private readonly windowed = new WindowedListController<EvalLiveRow>(this, {
    scroller: '.eval-scroll',
    cover: '.eval-sticky',
    kept: () => [this.inspected],
  });
  /** The open run, read once for each render: every card asks. */
  private inspecting = '';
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
        values.set(EVAL_OPEN_RUN, runId);
      }, 'push');
  }
  private get held() {
    return this.observation.data?.runs.some(
      (run) => run.id === this.inspecting && run.completionPolicy === 'hold-for-promotion',
    );
  }
  protected override willUpdate() {
    this.inspecting = this.view.get(EVAL_OPEN_RUN);
    this.inspected = this.inspecting || this.inspected;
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
  private trial(run: RunListRow, relaunch: EvalRelaunch | undefined) {
    const view = evalRunIdentityView(run);
    const rounds = evalRunFixRounds(run);
    return html`<article class=${this.cardClass(run)} data-testid="eval-live-trial">
      <div class="eval-panel-head">
        ${this.openButton(run, view?.trialLabel || view?.arm || run.variant || run.id.slice(0, 8))}
        <span class="status-pill ${run.status}">${run.status}</span>
      </div>
      ${renderEvalRunEngine(run)}
      ${view?.trialLabel && view.arm ? html`<span class="badge">${view.arm}</span>` : nothing}
      ${rounds
        ? html`<span class="badge" data-testid="eval-fix-rounds"
            >${evalFixRoundsLabel(rounds)}</span
          >`
        : nothing}
      ${renderEvalRelaunch(relaunch)} ${this.usage(run)}
      <small
        >Run ${run.id.slice(0, 8)} · ${STARTED.format(new Date(run.createdAt))} ·
        <a href=${`#family/${encodeURIComponent(run.familyId)}`}>Open family</a></small
      >
      <div class="bar">${this.picks.button(run, this.observation.data?.runs ?? [])}</div>
    </article>`;
  }
  private heading({ group, open }: EvalLiveRow) {
    const { id, kind, title, counts, runs } = group;
    const identity = evalGroupIdentityView(runs[0]);
    return html`<section class="live-group" data-testid="eval-live-group" data-kind=${kind}>
      <h3>
        <button
          class="fold"
          data-testid="eval-live-fold"
          data-group-id=${id}
          aria-expanded=${open}
          @click=${() =>
            this.view.update((values) => setEvalGroupOpen(values, id, !open), 'replace')}
        >
          <span aria-hidden="true">${open ? '▾' : '▸'}</span><span>${title}</span>
        </button>
      </h3>
      ${identity ? renderEvalIdentity(identity, true) : nothing}
      <p>${counts}</p>
    </section>`;
  }
  /** Goes to a group, which opens if it was folded. */
  private async jump(id: string) {
    this.view.update((values) => setEvalGroupOpen(values, id, true), 'replace');
    await this.updateComplete;
    this.windowed.scrollTo(id);
  }
  private card(run: RunListRow) {
    const { metrics } = run;
    return html`<article class=${this.cardClass(run)} data-testid="eval-live-hold">
      <div class="eval-panel-head">
        ${this.openButton(run, run.variant || metrics.actualModel || metrics.model || run.id)}
        <span class="badge">${run.completionPolicy}</span>
      </div>
      ${renderEvalRunEngine(run)}
      <strong>${run.status}</strong> ·
      ${run.prNumber ? `Published PR #${run.prNumber}` : 'No PR recorded'} ${this.usage(run)}
      <small
        >Run ${run.id.slice(0, 8)} ·
        <a href=${`#family/${encodeURIComponent(run.familyId)}`}>Open family</a></small
      >
    </article>`;
  }
  private runPanel() {
    return this.panel.render({
      runId: this.inspecting,
      before: this.held ? html`<div class="eval-panel">${this.receipt()}</div>` : nothing,
    });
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
    const { listed, matching, filters, groups, columns, rows, relaunches } = this.model.read(
      this.scope.narrow(data?.runs),
      this.view,
      this.windowed.width,
    );
    const first = this.windowed.current;
    const current = groups.find(
      ({ id, runs }) => id === first || runs.some((run) => run.id === first),
    );
    return html`<div class="eval-panel-head">
        <p>Groups with an active trial come first.</p>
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
            groups: filters,
            placeholder: 'Case, PR, ticket, repo, trial, model, runner or recipes',
            shown: matching.length,
            total: listed.length,
            noun: 'trials',
            dated: true,
            extra: html`${renderEvalLiveControls({
              view: this.view,
              groups,
              current: current?.id,
              jump: (id) => void this.jump(id),
            })}${this.scope.render(listed.length)}`,
          })
        : nothing}
      ${!listed.length && status === 'ready' && !this.scope.active
        ? html`<section class="eval-panel">No active or recent eval trials.</section>`
        : nothing}
      ${this.windowed.render(
        rows,
        (row) =>
          row.runs
            ? html`<div class="cards" style=${`--eval-columns:${columns}`}>
                ${row.runs.map((run) =>
                  row.group.kind === 'trial'
                    ? this.trial(run, relaunches.get(run.id))
                    : this.card(run),
                )}
              </div>`
            : this.heading(row),
        'eval-live-list',
      )}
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
    evalArmBadgeStyles,
    evalRunPanelStyles,
    windowedListStyles,
    evalLiveControlStyles,
  ];
}
