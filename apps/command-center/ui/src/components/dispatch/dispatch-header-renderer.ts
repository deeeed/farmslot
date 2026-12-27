import { html } from 'lit';

import { renderDispatchHelp } from './dispatch-wizard-help.js';
import type { DispatchWizardViewContext } from './dispatch-wizard-view-renderer.js';

export function renderDispatchHeader(
  ctx: Pick<
    DispatchWizardViewContext,
    'comparisonFlow' | 'comparisonLane' | 'openEvals' | 'exitComparisonMode' | 'enterComparisonFlow'
  >,
) {
  const comparing = ctx.comparisonFlow || ctx.comparisonLane;
  return html`
    <div class="header">
      <span class="header-title">Dispatch</span>
      <div class="header-actions">
        <button
          type="button"
          class="header-btn"
          data-testid="dispatch-open-evals"
          title="Plan a dataset of cases against several arms and launch blind trials"
          @click=${ctx.openEvals}
        >
          Run blind eval suite
        </button>
        <button
          type="button"
          class="header-btn ${comparing ? 'active' : ''}"
          data-testid="dispatch-compare-toggle"
          aria-pressed=${String(comparing)}
          title="Run a second runner or model on the same ticket/branch side-by-side"
          @click=${() => (comparing ? ctx.exitComparisonMode() : ctx.enterComparisonFlow())}
        >
          ${comparing ? 'Comparing against a run' : 'Compare against a run'}
        </button>
        ${renderDispatchHelp()}
      </div>
    </div>
  `;
}
