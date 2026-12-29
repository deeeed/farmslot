// Choosing the live trials to compare: a Compare toggle on each card, and the bar that opens them.
import { css, html, nothing, unsafeCSS } from 'lit';

import {
  EVAL_COMPARE_LIVE_MAX,
  EVAL_COMPARE_PICKS,
  isEvalTrialRun,
  openEvalLiveComparison,
  type RunListRow,
  type ViewStateContext,
  type ViewStateValues,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';

import { evalLiveTrialLabel } from './eval-live-trial-cards.js';
import { evalTargetKeys, type EvalTrialRow, evalTrialTarget } from './eval-live-trials.js';
import { EVAL_OPEN_RUN } from './eval-open-run.js';

/**
 * Two cases may share a pull request and ask different things, so the case id a launch recorded
 * decides (a generated one holds the objective's hash). Only trials without one go by their source.
 */
export function sameEvalCase(a: EvalTrialRow, b: EvalTrialRow): boolean {
  const [one, other] = [a, b].map(evalTrialTarget);
  const [keys, otherKeys] = [one, other].map(evalTargetKeys);
  if (one.caseId || other.caseId)
    return Boolean(one.caseId && other.caseId) && keys[0] === otherKeys[0];
  return otherKeys.some((key) => keys.includes(key));
}

/** Opens the picked trials in the live matrix. */
function openInMatrix(values: ViewStateValues, runIds: readonly string[]): void {
  // A run open beside the list would otherwise stay in front of the comparison.
  values.set(EVAL_OPEN_RUN, '');
  openEvalLiveComparison(values, runIds);
}

export class EvalComparePicks {
  constructor(
    private readonly view: ViewStateContext,
    private readonly open = openInMatrix,
  ) {}

  /** The picked trials that are still listed, in the order they were picked. */
  picked(runs: readonly RunListRow[]): RunListRow[] {
    return this.view
      .get(EVAL_COMPARE_PICKS)
      .map((id) => runs.find((run) => run.id === id))
      .filter((run) => run !== undefined);
  }

  private toggle(run: RunListRow, picked: readonly RunListRow[]): void {
    const ids = picked.map(({ id }) => id);
    this.view.set(
      EVAL_COMPARE_PICKS,
      ids.includes(run.id) ? ids.filter((id) => id !== run.id) : [...ids, run.id],
    );
  }

  /** The toggle of one card. `runs` are all listed trials, whatever a filter hides. */
  button(run: RunListRow, runs: readonly RunListRow[]) {
    if (!isEvalTrialRun(run)) return nothing;
    const picked = this.picked(runs);
    const on = picked.some(({ id }) => id === run.id);
    const refused = on
      ? ''
      : picked.length >= EVAL_COMPARE_LIVE_MAX
        ? `At most ${EVAL_COMPARE_LIVE_MAX} trials can be compared`
        : picked.length && !sameEvalCase(picked[0], run)
          ? 'Only trials of the same case can be compared'
          : '';
    return html`<button
      class="eval-button compare-pick"
      data-testid="eval-compare-pick"
      data-run-id=${run.id}
      aria-pressed=${on}
      aria-label=${`Compare ${evalLiveTrialLabel(run)}`}
      title=${refused || 'Pick this trial for a comparison'}
      ?disabled=${Boolean(refused)}
      @click=${() => this.toggle(run, picked)}
    >
      ${on ? '✓ Comparing' : 'Compare'}
    </button>`;
  }

  bar(runs: readonly RunListRow[]) {
    const picked = this.picked(runs);
    if (!picked.length) return nothing;
    return html`<div class="compare-bar" data-testid="eval-compare-bar" role="status">
      <span
        >${picked.length} of ${EVAL_COMPARE_LIVE_MAX} selected<span class="names"
          >: ${picked.map(evalLiveTrialLabel).join(', ')}</span
        ></span
      >
      <button
        class="eval-button primary"
        data-testid="eval-compare-open"
        ?disabled=${picked.length < 2}
        title=${picked.length < 2 ? 'Pick another trial of this case' : 'Open the comparison'}
        @click=${() =>
          this.view.update(
            (values) =>
              this.open(
                values,
                picked.map(({ id }) => id),
              ),
            'push',
          )}
      >
        Compare ${picked.length < 2 ? 'trials' : picked.length}
      </button>
      <button
        class="eval-button"
        data-testid="eval-compare-clear"
        @click=${() => this.view.set(EVAL_COMPARE_PICKS, [])}
      >
        Clear
      </button>
    </div>`;
  }
}

export const evalComparePickStyles = css`
  .compare-bar {
    position: sticky;
    bottom: 0;
    z-index: 4;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin: 8px 0;
    padding: 10px 12px;
    border: 1px solid ${unsafeCSS(colors.textAccent)};
    border-radius: 6px;
    background: ${unsafeCSS(colors.bgCard)};
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: 12px;
  }
  .compare-bar > span {
    flex: 1 1 100px;
    min-width: 0;
  }
  /* The filters already take most of a phone's list, so the bar keeps to one line there. */
  @media (max-width: 600px) {
    .compare-bar {
      flex-wrap: nowrap;
      padding: 5px 8px;
    }
    .compare-bar .names {
      display: none;
    }
  }
  .compare-pick[aria-pressed='true'] {
    border-color: ${unsafeCSS(colors.textAccent)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
`;
