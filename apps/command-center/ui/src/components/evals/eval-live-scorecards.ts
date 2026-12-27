// Scorecards of the trials this gateway ran, above the imported benchmark archive.
import { html, nothing } from 'lit';

import { type EvalLiveRollup, evalLiveRollupView } from '@farmslot/protocol';

function renderRow(row: EvalLiveRollup) {
  const view = evalLiveRollupView(row);
  return html`<tr data-testid="eval-live-scorecard">
    <td><strong>${view.title}</strong></td>
    <td>${row.profile}<br /><small>${view.arm}</small></td>
    <td>${view.counts}</td>
    <td>${view.review}</td>
    <td>${view.cost}</td>
  </tr>`;
}

export function renderEvalLiveScorecards(rows: readonly EvalLiveRollup[]) {
  if (!rows.length) return nothing;
  return html`<section class="eval-panel" data-testid="eval-live-scorecards">
    <h3>Live trials</h3>
    <p>Trials this gateway ran, by task profile, recipes, runner and model.</p>
    <div class="table-scroll" tabindex="0" role="region" aria-label="Live trial scorecards">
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
          ${rows.map(renderRow)}
        </tbody>
      </table>
    </div>
  </section>`;
}
