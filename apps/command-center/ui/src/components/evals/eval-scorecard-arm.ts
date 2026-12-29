// The trials behind one live scorecard, listed in the right panel like the run inventory.
import { css, html, nothing } from 'lit';

import {
  EVAL_SORT,
  evalFixRoundsLabel,
  type EvalLiveRollup,
  evalLiveRollupKey,
  evalLiveRollupView,
  evalRunFixRounds,
  evalRunIdentityView,
  isTerminalRunStatus,
  runDisplayTitle,
  type RunListRow,
  sortEvalRuns,
  type ViewStateContext,
} from '@farmslot/protocol';

import { renderRunnerModelBadge } from '../shared/runner-model-badge-render.js';

import {
  renderEvalHarnessChip,
  renderEvalProfileBadge,
  renderEvalRecipeArm,
  renderEvalReviewVerdict,
  renderEvalRunEngine,
  renderEvalTrialCounts,
} from './eval-arm-badges.js';
import type { EvalComparePicks } from './eval-compare-picks.js';
import { evalLiveUsage, evalUsageLines } from './eval-live-trials.js';
import { renderEvalSort } from './eval-sort.js';

export interface EvalScorecardArmOptions {
  view: ViewStateContext;
  /** Rollup key the link names. */
  arm: string;
  /** The row as the list shows it; absent when no listed trial counts in it. */
  row: EvalLiveRollup | undefined;
  /** Every listed run, whatever the filters hide. */
  runs: readonly RunListRow[] | undefined;
  picks: EvalComparePicks;
  open: (runId: string) => void;
}

/** The runs of one scorecard, in the date order of the link. */
export function evalScorecardRuns<T extends { id: string; createdAt: string }>(
  row: Pick<EvalLiveRollup, 'runIds'>,
  runs: readonly T[],
  sort: 'newest' | 'oldest',
): T[] {
  const ids = new Set(row.runIds);
  return sortEvalRuns(
    runs.filter(({ id }) => ids.has(id)),
    sort,
  );
}

function renderTrial(run: RunListRow, { runs = [], picks, open }: EvalScorecardArmOptions) {
  const identity = evalRunIdentityView(run);
  const rounds = evalRunFixRounds(run);
  const review = rounds
    ? evalFixRoundsLabel(rounds)
    : isTerminalRunStatus(run.status)
      ? 'Unreviewed'
      : 'No review verdict yet';
  return html`<article class="eval-panel eval-open-card" data-testid="eval-arm-trial">
    <div class="arm-trial-head">
      <button
        type="button"
        class="case"
        data-testid="eval-arm-trial-open"
        data-row-id=${run.id}
        @click=${() => open(run.id)}
      >
        ${runDisplayTitle(run).title}
      </button>
      <span class="status-pill ${run.status}">${run.status}</span>
    </div>
    <small
      >${[identity?.caseLabel, identity?.trialLabel, `Run ${run.id.slice(0, 8)}`]
        .filter(Boolean)
        .join(' · ')}</small
    >
    ${renderEvalRunEngine(run)}
    <div class="arm-trial-foot">
      <span
        >${[review, ...evalUsageLines(evalLiveUsage(run)).map(({ text }) => text)].join(
          ' · ',
        )}</span
      >
      ${picks.button(run, runs)}
    </div>
  </article>`;
}

function renderMissing({ arm, runs }: EvalScorecardArmOptions) {
  const text = !runs
    ? 'Reading runs…'
    : runs.some((run) => evalLiveRollupKey(run) === arm)
      ? 'The filters of the list hide every trial of this scorecard.'
      : 'This gateway lists no trial of this scorecard.';
  return html`<p role="status" data-testid="eval-arm-missing">${text}</p>`;
}

export function renderEvalScorecardArm(options: EvalScorecardArmOptions) {
  const { row, runs = [], view, picks } = options;
  if (!row)
    return html`<div class="eval-cockpit eval-scroll">
      ${renderMissing(options)}${picks.bar(runs)}
    </div>`;
  const trials = evalScorecardRuns(row, runs, view.get(EVAL_SORT));
  return html`<div class="eval-cockpit eval-scroll" data-testid="eval-scorecard-arm">
    <section class="eval-panel arm-summary">
      <div class="arm-badges">
        ${renderRunnerModelBadge(row, 'Unknown model')}
        ${renderEvalHarnessChip(row.harness, row.runner)}
        ${renderEvalProfileBadge(row.profile)}${renderEvalRecipeArm(row.armMode, row.libraries)}
      </div>
      <dl>
        <div>
          <dt>Trials</dt>
          <dd>${renderEvalTrialCounts(row)}</dd>
        </div>
        <div>
          <dt>Review</dt>
          <dd>${renderEvalReviewVerdict(row)}</dd>
        </div>
        <div>
          <dt>Recorded cost</dt>
          <dd>${evalLiveRollupView(row).cost}</dd>
        </div>
      </dl>
    </section>
    <div class="eval-panel-head">
      <h3>Trials</h3>
      ${trials.length > 1 ? renderEvalSort() : nothing}
    </div>
    ${trials.map((run) => renderTrial(run, options))} ${picks.bar(runs)}
  </div>`;
}

export const evalScorecardArmStyles = css`
  .arm-summary dl {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 24px;
    margin: 10px 0 0;
    font-size: 12px;
  }
  .arm-summary dt {
    margin-bottom: 4px;
    font-size: 11px;
    opacity: 0.8;
  }
  .arm-summary dd {
    margin: 0;
  }
  .arm-trial-head,
  .arm-trial-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
  }
  .eval-open-card > small {
    display: block;
    margin: 2px 0 6px;
  }
  .arm-trial-head .case {
    flex: 1;
    min-width: 0;
    padding: 4px 0;
    border: 0;
    background: transparent;
    font: inherit;
    font-size: 13px;
    font-weight: 700;
    text-align: left;
    overflow-wrap: anywhere;
    cursor: pointer;
  }
  .arm-trial-foot {
    flex-wrap: wrap;
    margin-top: 8px;
  }
`;
