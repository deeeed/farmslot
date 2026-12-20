// The retrospective card: how the run went, what it learned, and what each answer does.
import { html, nothing } from 'lit';

import type { PendingDecision, RetrospectivePayload } from '@farmslot/protocol';

import { feedbackSummaryLabel } from '../runs/family-observability-retrospective-renderers.js';

function renderOutcomeRows(payload: RetrospectivePayload) {
  return html`
    <div class="retro-row">
      <span class="retro-label">Outcome</span><span class="retro-value">${payload.outcome}</span>
    </div>
    ${payload.ciWatch
      ? html`
          <div class="retro-row">
            <span class="retro-label">CI Watch</span>
            <span class="retro-value">
              ${payload.ciWatch.result ?? 'unknown'}
              ${payload.ciWatch.total != null
                ? html` · ${payload.ciWatch.passed ?? 0}/${payload.ciWatch.total} passed`
                : nothing}
              ${(payload.ciWatch.failed ?? 0) > 0
                ? html` · ${payload.ciWatch.failed} failed`
                : nothing}
              ${(payload.ciWatch.pending ?? 0) > 0
                ? html` · ${payload.ciWatch.pending} pending`
                : nothing}
            </span>
          </div>
        `
      : nothing}
    ${payload.reviewVerdict
      ? html`
          <div class="retro-row">
            <span class="retro-label">Review</span
            ><span class="retro-value">${payload.reviewVerdict}</span>
          </div>
        `
      : nothing}
    ${payload.reviewSummary
      ? html`
          <div class="retro-row">
            <span class="retro-label">Review Summary</span>
            <div class="retro-text">${payload.reviewSummary}</div>
          </div>
        `
      : nothing}
    ${payload.commentsTriageSummary
      ? html`
          <div class="retro-row">
            <span class="retro-label">Reviewer comments</span>
            <span class="retro-value">
              ${payload.commentsTriageSummary.total} total · ${payload.commentsTriageSummary.real}
              REAL · ${payload.commentsTriageSummary.fixed} fixed
              ${payload.commentsTriageSummary.actionablePaths?.length
                ? html` · paths: ${payload.commentsTriageSummary.actionablePaths.join(', ')}`
                : nothing}
            </span>
          </div>
        `
      : nothing}
    ${payload.feedbackSummary
      ? html`
          <div class="retro-row">
            <span class="retro-label">Feedback</span>
            <span class="retro-value" data-testid="feedback-summary"
              >${feedbackSummaryLabel(payload.feedbackSummary)}</span
            >
          </div>
        `
      : nothing}
  `;
}

function renderLearnings(payload: RetrospectivePayload) {
  return html`
    ${payload.rootLearnings || payload.deltaLearnings
      ? html`
          ${payload.rootLearnings
            ? html`
                <details class="retro-details">
                  <summary>
                    Original fix-bug
                    learnings${payload.rootRunId
                      ? html` (run ${payload.rootRunId.slice(0, 8)})`
                      : nothing}
                  </summary>
                  <div class="retro-text">${payload.rootLearnings}</div>
                </details>
              `
            : nothing}
          ${payload.deltaLearnings
            ? html`
                <details class="retro-details" open>
                  <summary>Reviewer-driven delta</summary>
                  <div class="retro-text">${payload.deltaLearnings}</div>
                </details>
              `
            : nothing}
        `
      : payload.workerLearnings
        ? html`
            <details class="retro-details">
              <summary>Worker Learnings</summary>
              <div class="retro-text">${payload.workerLearnings}</div>
            </details>
          `
        : nothing}
    ${payload.reportExcerpt
      ? html`
          <details class="retro-details">
            <summary>Worker Report</summary>
            <div class="retro-text">${payload.reportExcerpt}</div>
          </details>
        `
      : nothing}
  `;
}

export function renderRetrospectiveCard(d: PendingDecision) {
  const payload = d.payload as RetrospectivePayload | undefined;
  if (!payload || payload.kind !== 'retrospective') return nothing;
  const familyHref = d.runMeta?.familyId
    ? `#family/${d.runMeta.familyId}${d.runMeta.runId ? `?run=${encodeURIComponent(d.runMeta.runId)}` : ''}`
    : null;
  return html`
    <div class="retro-card">
      <div class="retro-what">${payload.whatThisIs}</div>
      ${renderOutcomeRows(payload)} ${renderLearnings(payload)}
      ${familyHref
        ? html`<a class="retro-open" href=${familyHref}>Open retrospective →</a>`
        : nothing}
      <div class="retro-effects">
        ${payload.actionEffects.map(
          (effect) => html`
            <div class="retro-effect">
              <div class="retro-effect-label">
                ${d.actions.find((action) => action.id === effect.actionId)?.label ??
                effect.actionId}
              </div>
              <div class="retro-effect-text">${effect.summary}</div>
            </div>
          `,
        )}
      </div>
    </div>
  `;
}
