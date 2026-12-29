import { css, html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  clearEvalComparison,
  EVAL_BENCH_COMPARE,
  EVAL_BENCH_FILE,
  EVAL_COMPARE_LIVE_MAX,
  EVAL_SCORECARD_VIEW,
  type EvalBenchResult,
  type EvalLiveRollup,
  evalLiveRollupKey,
  evalLiveRollups,
  filterEvalBenchTrials,
  filterEvalScorecardRuns,
  isEvalTrialRun,
  Methods,
  type RunListRow,
  type ViewStateValues,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import './eval-bench-comparison-view.js';
import './eval-live-comparison.js';

import { getState, subscribe } from '../../state.js';
import { ViewStateController } from '../../utils/view-state.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { evalArmBadgeStyles } from './eval-arm-badges.js';
import { evalBenchTableStyles, renderEvalBenchArchive } from './eval-bench-archive.js';
import { evalCockpitStyles } from './eval-cockpit-styles.js';
import { EvalComparePicks, evalComparePickStyles } from './eval-compare-picks.js';
import { evalFilterBarStyles, renderEvalFilterBar } from './eval-filter-bar.js';
import { evalLiveScorecardStyles, renderEvalLiveScorecards } from './eval-live-scorecards.js';
import { EVAL_OPEN_RUN, openEvalRun } from './eval-open-run.js';
import { EvalRunPanel, evalRunPanelStyles, renderEvalPanelBack } from './eval-run-panel.js';
import { evalScorecardArmStyles, renderEvalScorecardArm } from './eval-scorecard-arm.js';
import { evalScorecardFilters } from './eval-scorecard-filters.js';
import { EvalSplitController, evalSplitStyles } from './eval-split-panel.js';
import { EvalStickyController, evalStickyStyles } from './eval-sticky.js';

/** Leaves the open trial or comparison of an arm, and keeps the arm and the trials picked in it. */
function showArm(values: ViewStateValues, arm: string): void {
  values.set(EVAL_OPEN_RUN, '');
  values.set(EVAL_SCORECARD_VIEW.arm, arm);
  values.set(EVAL_SCORECARD_VIEW.compare, []);
}

@customElement('eval-bench-view')
export class EvalBenchView extends LitElement {
  private readonly data = new ResourceQueryController<EvalBenchResult>(this);
  private readonly view = new ViewStateController(this).state;
  private readonly sticky = new EvalStickyController(this);
  private readonly picks = new EvalComparePicks(this.view, (values, runIds) =>
    this.openComparison(values, runIds),
  );
  private readonly panel = new EvalRunPanel(this);
  private readonly split = new EvalSplitController(this, {
    // Without the archive there is nothing to compare, and the list says why.
    selected: () => this.arm || (this.data.state.data ? (this.compared[0] ?? '') : ''),
    close: () =>
      this.view.update((values) => {
        // A phone has to close one arm to pick a trial in the next, so its picks stay.
        if (this.arm) showArm(values, '');
        else clearEvalComparison(values);
      }, 'replace'),
    wide: () => (this.arm ? this.comparing : this.compared.length > 0),
  });

  @state() private runs = getState().runsObservation;
  private unsubscribe?: () => void;

  connectedCallback(): void {
    super.connectedCallback();
    this.runs = getState().runsObservation;
    this.unsubscribe = subscribe(({ runsObservation }) => (this.runs = runsObservation));
    this.data.setQuery(resourceQuery<EvalBenchResult>(Methods.EVAL_BENCH_GET, {}));
  }
  disconnectedCallback(): void {
    this.unsubscribe?.();
    super.disconnectedCallback();
  }
  /** Rollup key of the open live scorecard. */
  private get arm(): string {
    return this.view.get(EVAL_SCORECARD_VIEW.arm);
  }
  /** The arm's trial open in the panel. The live matrix may leave a run behind, which is not one. */
  private get openRun(): string {
    return this.arm && this.view.get(EVAL_OPEN_RUN);
  }
  private get comparedLive(): readonly string[] {
    return this.view.get(EVAL_SCORECARD_VIEW.compare);
  }
  private get comparing(): boolean {
    return !this.openRun && this.comparedLive.length > 0;
  }
  /** Archived trials in the comparison. */
  private get compared(): readonly string[] {
    return this.arm ? [] : this.view.get(EVAL_BENCH_COMPARE);
  }
  /** Compares the picked trials here, where an arm stays one press away. */
  private openComparison(values: ViewStateValues, runIds: readonly string[]): void {
    const first = this.runs.data?.runs.find(({ id }) => id === runIds[0]);
    const arm = this.arm || (first ? evalLiveRollupKey(first) : '');
    clearEvalComparison(values);
    showArm(values, arm);
    values.set(EVAL_SCORECARD_VIEW.compare, runIds.slice(0, EVAL_COMPARE_LIVE_MAX));
  }
  private readonly compare = (...runIds: string[]): void => {
    if (runIds.join() === this.compared.join()) return this.split.close();
    this.view.update((values) => {
      if (this.arm) showArm(values, '');
      values.set(EVAL_BENCH_COMPARE, runIds);
      values.set(EVAL_BENCH_FILE, '');
    });
  };
  /** Trials picked in one arm stay picked in the next, since a case is compared across arms. */
  private readonly pressArm = (key: string): void => {
    if (key === this.arm) return this.split.close();
    this.view.update((values) => {
      values.set(EVAL_BENCH_COMPARE, []);
      showArm(values, key);
    }, 'push');
  };
  private readonly backToArm = (): void => {
    const run = this.openRun;
    this.view.update((values) => showArm(values, this.arm), 'push');
    void this.updateComplete.then(() =>
      this.renderRoot
        .querySelector<HTMLElement>(`[data-row-id="${CSS.escape(run || this.arm)}"]`)
        ?.focus(),
    );
  };

  render() {
    const runs = this.runs.data?.runs;
    const live = (runs ?? []).filter(isEvalTrialRun);
    const liveRows = filterEvalScorecardRuns(live, this.view);
    const rollups = evalLiveRollups(liveRows);
    return this.split.render({
      testId: 'eval-bench-layout',
      label: this.arm && !this.comparing ? 'Scorecard trials' : 'Trial comparison',
      list: this.list(live, liveRows.length, rollups),
      detail: () => this.detail(rollups),
      runIds: this.openRun ? [this.openRun] : this.arm ? this.comparedLive : this.compared,
      // Its own pickers change the trials, and keep their focus while they do.
      detailKey: this.openRun || (this.arm && !this.comparing ? this.arm : 'comparison'),
    });
  }
  private detail(rollups: readonly EvalLiveRollup[]) {
    const runs = this.runs.data?.runs;
    if (!this.arm)
      return html`<eval-bench-comparison-view
        .bench=${this.data.state.data ?? null}
      ></eval-bench-comparison-view>`;
    const back = renderEvalPanelBack('Back to arm', this.backToArm);
    if (this.openRun) return this.panel.render({ runId: this.openRun, before: back });
    if (this.comparing)
      return html`<div class="run-panel">
        ${back}<eval-live-comparison
          .field=${EVAL_SCORECARD_VIEW.compare}
          .runs=${runs ?? []}
        ></eval-live-comparison>
      </div>`;
    return renderEvalScorecardArm({
      view: this.view,
      arm: this.arm,
      row: rollups.find(({ key }) => key === this.arm),
      runs: runs?.filter(isEvalTrialRun),
      picks: this.picks,
      open: (runId) => this.view.update((values) => openEvalRun(values, runId), 'push'),
    });
  }
  private list(live: readonly RunListRow[], liveShown: number, rollups: readonly EvalLiveRollup[]) {
    const { view } = this;
    const archived = this.data.state.data?.trials ?? [];
    const trials = filterEvalBenchTrials(archived, view);
    const total = live.length + archived.length;
    const filters = evalScorecardFilters(live, archived, view);
    return html`<div class="eval-cockpit eval-scroll">
      <div class="eval-panel-head">
        <p>Live trials of this gateway first, then the imported benchmark archive.</p>
        <button class="eval-button" @click=${() => void this.data.retry()}>Refresh</button>
      </div>
      ${total
        ? renderEvalFilterBar({
            view,
            groups: filters.shared,
            elsewhere: filters.archive,
            placeholder: 'Case, PR, model, runner, harness or verdict',
            shown: liveShown + trials.length,
            total,
            noun: 'trials',
            dated: archived.length > 0,
          })
        : nothing}
      ${renderEvalLiveScorecards({ rows: rollups, selected: this.arm, press: this.pressArm })}
      ${renderEvalBenchArchive({
        view,
        state: this.data.state,
        trials,
        filters: filters.archive,
        runs: this.runs.data?.runs ?? [],
        compared: this.compared,
        compare: this.compare,
      })}
      ${this.arm || this.compared.length ? nothing : this.picks.bar(live)}
    </div>`;
  }
  static styles = [
    evalCockpitStyles,
    evalFilterBarStyles,
    evalStickyStyles,
    evalSplitStyles,
    evalArmBadgeStyles,
    evalBenchTableStyles,
    evalLiveScorecardStyles,
    evalScorecardArmStyles,
    evalRunPanelStyles,
    evalComparePickStyles,
    css`
      :host {
        display: block;
        height: 100%;
        min-height: 0;
      }
      .eval-cockpit {
        grid-template-columns: minmax(0, 1fr);
      }
      .eval-panel {
        min-width: 0;
      }
      small,
      p {
        overflow-wrap: anywhere;
      }
    `,
  ];
}
