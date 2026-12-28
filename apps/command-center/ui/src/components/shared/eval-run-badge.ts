import { css, html, nothing, unsafeCSS } from 'lit';

import {
  evalRunBadge,
  type EvalRunDisplayCarrier,
  type EvalRunIdentityView,
  evalRunIdentityView,
  type Run,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';

type EvalRunBadgeInput = Partial<Pick<Run, 'lane'>> & { variant?: string | null };

/** Outlined so it never reads as a flow badge, over a solid fill that keeps 4.5:1 on any row; shared by run rows, run detail and family runs. */
export const evalRunBadgeStyles = css`
  .eval-run-badge {
    display: inline-block;
    padding: 1px 6px;
    border: 1px solid ${unsafeCSS(colors.textAccent)};
    border-radius: 4px;
    background: ${unsafeCSS(colors.bgSurface)};
    color: ${unsafeCSS(colors.textAccent)};
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.05em;
    white-space: nowrap;
    vertical-align: middle;
  }
  .eval-run-badge.blind {
    background: ${unsafeCSS(colors.textAccent)};
    color: ${unsafeCSS(colors.bgBase)};
  }
  .eval-identity {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 8px;
    min-width: 0;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: 11px;
  }
  .eval-identity > * {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .eval-identity a {
    color: ${unsafeCSS(colors.accent)};
    text-decoration: none;
  }
  .eval-identity a:hover {
    color: ${unsafeCSS(colors.textPrimary)};
    text-decoration: underline;
  }
  .eval-identity a:focus-visible {
    outline: 1px solid ${unsafeCSS(colors.accent)};
    outline-offset: 2px;
  }
  .eval-identity .eval-task {
    flex-basis: 100%;
  }
  .eval-identity .eval-opaque-id {
    color: ${unsafeCSS(colors.textMuted)};
  }
`;

export function renderEvalRunBadge(run: EvalRunBadgeInput, flowSaysEval = false) {
  const badge = evalRunBadge(run, flowSaysEval);
  if (!badge) return nothing;
  return html`<span class="badge eval-run-badge" data-testid="eval-run-badge" title=${badge.title}
    >${badge.label}</span
  >`;
}

function evalPill(id: string, label: string, title: string, className = '') {
  return html`<span
    class="badge eval-run-badge ${className}"
    data-testid=${`eval-run-${id}`}
    title=${title}
    >${label}</span
  >`;
}

/** Which arm of the comparison this is, and whether its worker is blind. */
function renderEvalRunPills(view: EvalRunIdentityView) {
  return html`${view.blind
    ? evalPill('blind', 'BLIND', 'The worker never sees the source below', 'blind')
    : nothing}${view.arm ? evalPill('arm', view.arm, 'Recipe libraries of this arm') : nothing}`;
}

/**
 * The operator-only source of an eval run, under its title. `detail` links the source and adds the
 * opaque ticket, which a list row already shows in its own column. Nothing for any other run.
 */
export function renderEvalRunIdentity(
  run: EvalRunDisplayCarrier & Pick<Run, 'ticketOrPr'>,
  detail = false,
) {
  const view = evalRunIdentityView(run);
  return view ? renderEvalIdentity(view, detail) : nothing;
}

export function renderEvalIdentity(view: EvalRunIdentityView, detail: boolean) {
  return html`<div class="eval-identity" data-testid="eval-run-identity">
    ${renderEvalRunPills(view)}
    ${detail && view.sourceUrl
      ? html`<a
          data-testid="eval-run-source"
          href=${view.sourceUrl}
          target="_blank"
          rel="noopener noreferrer"
          >${view.caseLabel} ↗</a
        >`
      : html`<span data-testid="eval-run-source">${view.caseLabel}</span>`}
    ${view.jiraKey ? html`<span data-testid="eval-run-jira">${view.jiraKey}</span>` : nothing}
    ${view.reviewRange
      ? html`<span data-testid="eval-run-review-range">${view.reviewRange}</span>`
      : nothing}
    ${view.trialLabel ? html`<span title="Trial label">${view.trialLabel}</span>` : nothing}
    ${detail
      ? html`<span class="eval-opaque-id" data-testid="eval-run-opaque-id">${view.opaqueId}</span>`
      : nothing}
    ${view.taskSummary
      ? html`<span class="eval-task" data-testid="eval-run-task">${view.taskSummary}</span>`
      : nothing}
  </div>`;
}
