import { css, html, nothing, unsafeCSS } from 'lit';

import type {
  EvalEligibilityTone,
  EvalEligibilityView,
  EvalReferenceView,
  EvalRunProvenanceView,
} from '@farmslot/protocol';

import { colors, radii, spacing } from '../../styles/theme-tokens.js';

const TONE_COLORS: Record<EvalEligibilityTone, string> = {
  pending: colors.textMuted,
  ok: colors.statusOk,
  warn: colors.statusWarn,
  fail: colors.statusFail,
};

export const evalProvenanceStyles = css`
  .strip {
    margin-bottom: ${unsafeCSS(spacing.sm)};
    padding: ${unsafeCSS(spacing.sm)};
    background: ${unsafeCSS(colors.bgCard)};
    border-left: 3px solid ${unsafeCSS(colors.accent)};
    border-radius: ${unsafeCSS(radii.sm)};
    font-size: 12px;
  }
  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px 12px;
    min-width: 0;
  }
  .facts {
    margin: 6px 0 0;
  }
  .fact {
    display: flex;
    gap: 4px;
    min-width: 0;
  }
  dt,
  .muted {
    color: ${unsafeCSS(colors.textMuted)};
  }
  dd {
    margin: 0;
    overflow-wrap: anywhere;
  }
  a {
    color: ${unsafeCSS(colors.accent)};
    text-decoration: none;
    cursor: pointer;
  }
  a:hover {
    color: ${unsafeCSS(colors.textPrimary)};
  }
  a:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accent)};
  }
  .title {
    overflow-wrap: anywhere;
  }
  .eligibility {
    margin-left: auto;
    padding: 1px 6px;
    border: 1px solid currentColor;
    border-radius: 4px;
    font-size: 10px;
    font-weight: 700;
  }
  .warn {
    color: ${unsafeCSS(colors.statusWarn)};
  }
`;

function renderReferenceLabel(reference: EvalReferenceView) {
  const { link, label } = reference;
  if (link?.kind === 'url')
    return html`<a
      data-testid="eval-reference-link"
      href=${link.url}
      target="_blank"
      rel="noopener noreferrer"
      >${label} ↗</a
    >`;
  if (link?.kind === 'run')
    return html`<a
      data-testid="eval-reference-link"
      href=${`#run/${encodeURIComponent(link.runId)}`}
      title=${link.runId}
      >${label}</a
    >`;
  return html`<code>${label}</code>`;
}

function renderEligibility(eligibility: EvalEligibilityView) {
  return html`<span
    class="eligibility"
    data-testid="eval-eligibility"
    style=${`color:${TONE_COLORS[eligibility.tone]}`}
    title=${eligibility.reason ?? 'Blind comparison eligibility'}
    >${eligibility.status}</span
  >`;
}

/**
 * The operator-only reference strip. `readError` is why the last trial read failed; with
 * `saved`, the strip still shows the previous answer, so it says that answer may be out of date.
 */
export function renderEvalProvenance(
  view: EvalRunProvenanceView,
  readError?: string,
  saved = false,
) {
  const { reference, eligibility } = view;
  return html`<section
    class="strip"
    aria-label="Eval reference and provenance"
    data-testid="run-eval-provenance"
  >
    <div class="line">
      <strong title="Operator only. Never sent to the worker.">Eval reference</strong>
      ${reference
        ? html`<span class="muted">${reference.kindLabel}</span> ${renderReferenceLabel(reference)}
            ${reference.title ? html`<span class="title">${reference.title}</span>` : nothing}`
        : view.hasTrial && !readError
          ? html`<span class="muted">Loading reference…</span>`
          : nothing}
      ${view.tickets.map(({ ref, url }) =>
        url
          ? html`<a href=${url} target="_blank" rel="noopener noreferrer">${ref} ↗</a>`
          : html`<span>${ref}</span>`,
      )}
      ${eligibility ? renderEligibility(eligibility) : nothing}
    </div>
    <dl class="line facts">
      ${view.facts.map(
        ({ id, label, value, detail, warn }) =>
          html`<div class="fact" data-testid=${`eval-fact-${id}`} title=${detail}>
            <dt>${label}</dt>
            <dd class=${warn ? 'warn' : ''}>${value}</dd>
          </div>`,
      )}
    </dl>
    ${readError
      ? html`<div class="warn" role="status" data-testid="eval-provenance-error">
          ${saved ? 'Eval result may be out of date' : 'Eval result unavailable'}: ${readError}
        </div>`
      : nothing}
    ${eligibility?.reason
      ? html`<div class="muted" data-testid="eval-eligibility-reason">${eligibility.reason}</div>`
      : nothing}
  </section>`;
}
