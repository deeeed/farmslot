// Scorecards of the trials this gateway ran, above the imported benchmark archive. A row opens its
// arm in the right panel.
import { css, html, nothing, unsafeCSS } from 'lit';

import { type EvalLiveRollup, evalLiveRollupView } from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';
import { renderRunnerModelBadge } from '../shared/runner-model-badge-render.js';

import {
  renderEvalHarnessChip,
  renderEvalProfileBadge,
  renderEvalRecipeArm,
  renderEvalReviewVerdict,
  renderEvalTrialCounts,
} from './eval-arm-badges.js';

export interface EvalLiveScorecardsOptions {
  rows: readonly EvalLiveRollup[];
  /** Key of the arm that is open. */
  selected: string;
  press: (key: string) => void;
}

function renderRow(row: EvalLiveRollup, { selected, press }: EvalLiveScorecardsOptions) {
  const view = evalLiveRollupView(row);
  const open = row.key === selected;
  return html`<tr
    class="scorecard-row ${open ? 'selected' : ''}"
    data-testid="eval-live-scorecard"
    @click=${() => press(row.key)}
  >
    <td>
      <button
        type="button"
        class="scorecard-open"
        data-testid="eval-scorecard-open"
        data-row-id=${row.key}
        aria-expanded=${open}
        aria-label=${`${view.title}, ${row.profile}, ${view.arm}: show its trials`}
      >
        ${renderRunnerModelBadge(row, 'Unknown model')}
        ${renderEvalHarnessChip(row.harness, row.runner)}
      </button>
    </td>
    <td>
      <div class="arm-badges">
        ${renderEvalProfileBadge(row.profile)}${renderEvalRecipeArm(row.armMode, row.libraries)}
      </div>
    </td>
    <td>${renderEvalTrialCounts(row)}</td>
    <td>${renderEvalReviewVerdict(row)}</td>
    <td>${view.cost}</td>
  </tr>`;
}

export function renderEvalLiveScorecards(options: EvalLiveScorecardsOptions) {
  const { rows } = options;
  if (!rows.length) return nothing;
  return html`<section class="eval-panel" data-testid="eval-live-scorecards">
    <h3>Live trials</h3>
    <p>
      Trials this gateway ran, by task profile, recipes, runner and model. Open one to list its
      trials.
    </p>
    <div class="table-scroll live-scorecards" role="region" aria-label="Live trial scorecards">
      <table>
        <thead>
          <tr>
            <th>Runner × Model</th>
            <th>Profile / recipes</th>
            <th>Trials</th>
            <th>Review</th>
            <th>Recorded cost</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map((row) => renderRow(row, options))}
        </tbody>
      </table>
    </div>
  </section>`;
}

export const evalLiveScorecardStyles = css`
  .live-scorecards :is(th, td):is(*, :first-child, :last-child) {
    min-width: 0;
  }
  .scorecard-row {
    cursor: pointer;
  }
  .scorecard-row:hover {
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  button.scorecard-open,
  button.scorecard-open:is(:hover, [aria-expanded='true']) {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 6px;
    max-width: 100%;
    padding: 2px;
    border: 0;
    background: transparent;
    color: ${unsafeCSS(colors.textPrimary)};
    font: inherit;
    text-align: left;
  }
  .scorecard-open:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accent)};
    outline-offset: 2px;
  }
  /* Too narrow for five columns, as beside an open panel or on a phone: each arm is a card. */
  @container (max-width: 700px) {
    .eval-scroll .live-scorecards {
      max-height: none;
      overflow: visible;
    }
    .live-scorecards :is(table, tbody) {
      display: block;
    }
    .live-scorecards thead {
      display: none;
    }
    .live-scorecards tr {
      display: grid;
      gap: 6px;
      padding: 10px 12px;
      border-bottom: 1px solid ${unsafeCSS(colors.textMuted)}55;
    }
    .live-scorecards td {
      padding: 0;
      border: 0;
    }
  }
`;
