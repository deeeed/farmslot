import { html, nothing } from 'lit';

import { evalRunIdentityView, type RunListRow } from '@farmslot/protocol';

import { renderEvalRunIdentity } from '../shared/eval-run-badge.js';
import { renderRunTitle } from '../shared/run-title.js';
import { renderSkillOnlyBadge } from '../shared/skill-only-badge.js';

/** Run Detail's heading: the run's work item, or the source title of an eval trial. */
export function renderRunDetailTitle(run: RunListRow, ticketUrl: string | null) {
  const evalTitle = evalRunIdentityView(run)?.title;
  if (evalTitle) return html`<h2 data-testid="run-detail-eval-title">${evalTitle}</h2>`;
  return html`<h2>
      ${ticketUrl
        ? html`<a
            href=${ticketUrl}
            target="_blank"
            rel="noopener noreferrer"
            style="color:inherit; text-decoration:none"
            title="Open work item"
            >${run.ticketOrPr}</a
          >`
        : run.ticketOrPr}
    </h2>
    ${renderSkillOnlyBadge(run)}`;
}

/** The line under the heading: the run's title, or an eval trial's source, arm and own id. */
export function renderRunDetailSummary(run: RunListRow) {
  if (evalRunIdentityView(run)) return renderEvalRunIdentity(run, true);
  return run.summary ? renderRunTitle(run, 'header-summary') : nothing;
}
