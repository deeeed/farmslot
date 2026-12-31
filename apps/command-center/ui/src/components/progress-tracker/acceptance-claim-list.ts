import { html, nothing, type TemplateResult } from 'lit';

import { formatEvidenceReviewVideoTime } from '@farmslot/adapter-sdk/evidence';
import {
  acceptanceClaimLabel,
  type AcceptanceClaimRow,
  canDraftCriterion,
  type CriterionDraftActions,
  isProvenClaimState,
  type VisualJudgmentFeedback,
} from '@farmslot/review-dispatch';
import { publicationGateCssVariables } from '@farmslot/theme';

import { fonts, radii, spacing } from '../../styles/theme-tokens.js';
import {
  renderVisualClaimJudgment,
  visualClaimJudgmentStyles,
} from '../workspace/visual-claim-judgment.js';

export interface AcceptanceClaimListActions {
  busy?: boolean;
  drafts?: CriterionDraftActions;
  feedback?: VisualJudgmentFeedback;
  /** The run the reasons are written for. */
  reviewScope?: string;
  reviewReason?: (id: string) => string;
  changeReviewReason?: (id: string, reason: string) => void;
  recordReview?: (id: string, verdict: 'confirmed' | 'rejected') => void;
  focusClaim?: (id: string) => void | Promise<void>;
  /** False hides a row's Review evidence: there is nothing for it to open. */
  canFocus?: (id: string) => boolean;
  /** Optional label for the row's proof action button (defaults to "Review evidence"). */
  focusLabel?: (id: string) => TemplateResult | string | undefined;
  /** Optional inline proof strip shown directly on the row (e.g. screenshot thumbnails). */
  inlineProof?: (id: string) => TemplateResult | typeof nothing;
  details?: (id: string) => TemplateResult | typeof nothing;
}

/** The same AC rows appear at the gate, in its preview and beside evidence. */
export function renderAcceptanceClaimList(
  rows: readonly AcceptanceClaimRow[],
  actions: AcceptanceClaimListActions,
) {
  return html`<ul
    class="acceptance-claim-list gate-claims"
    tabindex="0"
    aria-label="Acceptance criteria"
  >
    ${rows.map((claim) => {
      const verdict =
        claim.source?.status?.verdict ??
        (claim.source?.evidenceLinked ? 'evidence-linked' : 'none');
      const drafts = claim.source && canDraftCriterion(claim.source) ? actions.drafts : undefined;
      const visual = claim.judgment?.claim.status?.proofMode !== 'state';
      return html`<li
        class="ac-row ac-${verdict}"
        data-testid="acceptance-row"
        data-gate-ac=${claim.id}
        data-ac-id=${claim.id}
        data-ac-verdict=${verdict}
      >
        <strong class="ac-id">${claim.id}</strong>
        <div class="gate-claim-text">
          <span class="ac-text">${claim.text}</span>
          ${claim.detail ? html`<p>${claim.detail}</p>` : nothing}
          ${claim.origin
            ? html`<p data-testid="acceptance-origin" data-source-id=${claim.origin.reference}>
                ${claim.origin.url
                  ? html`<a href=${claim.origin.url} target="_blank" rel="noopener noreferrer"
                      >${claim.origin.label}</a
                    >`
                  : claim.origin.label}
                ${claim.origin.body
                  ? html`<span>${claim.origin.body}</span>`
                  : html`<span>${claim.origin.reference}</span>`}
              </p>`
            : nothing}
        </div>
        ${html`<span
          class="gate-state ac-verdict"
          data-state=${claim.tone}
          data-review-complete=${String(isProvenClaimState(claim.state))}
          title=${claim.detail}
          role="status"
          >${acceptanceClaimLabel(claim)}</span
        >`}
        ${actions.canFocus?.(claim.id) === false
          ? nothing
          : html`<button
              class="gate-secondary ac-focus-btn"
              data-testid=${`criterion-evidence-${claim.id}`}
              type="button"
              ?disabled=${!actions.focusClaim}
              @click=${() => void actions.focusClaim?.(claim.id)}
            >
              ${actions.focusLabel?.(claim.id) ??
              html`Review
              evidence${claim.judgment?.media.clip
                ? ` · ${formatEvidenceReviewVideoTime(claim.judgment.media.clip.startMs / 1000, false)}`
                : ''}`}<span class="gate-sr-only"> for ${claim.id}</span>
            </button>`}
        ${drafts
          ? html`<div class="criterion-draft-actions">
              ${claim.draft
                ? html`<button
                    type="button"
                    class="gate-secondary"
                    data-testid=${`criterion-undo-${claim.id}`}
                    ?disabled=${actions.busy}
                    @click=${() => drafts.model.undo(claim.id)}
                  >
                    Undo
                  </button>`
                : html` <button
                      type="button"
                      class="gate-primary"
                      data-testid=${`criterion-confirm-${claim.id}`}
                      ?disabled=${actions.busy ||
                      Boolean(drafts.model.submissionActionId) ||
                      !drafts.model.ready}
                      @click=${() => drafts.choose(claim.id, 'confirm')}
                    >
                      Confirm
                    </button>
                    <button
                      type="button"
                      class="gate-secondary"
                      data-testid=${`criterion-skip-${claim.id}`}
                      title=${drafts.skipDisabledReason?.(claim.id) ?? ''}
                      ?disabled=${actions.busy ||
                      Boolean(drafts.model.submissionActionId) ||
                      !drafts.model.ready ||
                      !drafts.canSkip(claim.id)}
                      @click=${() => drafts.choose(claim.id, 'skip')}
                    >
                      Skip
                    </button>`}
              ${claim.draft?.choice !== 'confirm' && drafts.skipDisabledReason?.(claim.id)
                ? html`<span>${drafts.skipDisabledReason(claim.id)}</span>`
                : nothing}
              ${claim.draft
                ? html`<span>Pending approval</span
                    ><label
                      >${claim.draft.choice === 'skip' ? 'Skip reason' : 'Note'}<input
                        data-testid=${`criterion-note-${claim.id}`}
                        type="text"
                        .value=${claim.draft.note}
                        ?disabled=${actions.busy}
                        @input=${(event: Event) =>
                          drafts.choose(
                            claim.id,
                            claim.draft!.choice,
                            (event.target as HTMLInputElement).value,
                          )}
                        @keydown=${(event: KeyboardEvent) => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            (event.target as HTMLInputElement).blur();
                          }
                        }}
                    /></label>`
                : nothing}
              ${drafts.model.error &&
              (!drafts.model.error.claimId || drafts.model.error.claimId === claim.id)
                ? html`<span role="alert">${drafts.model.error.message}</span
                    ><button class="gate-secondary" @click=${drafts.model.error.retry}>
                      Retry
                    </button>`
                : nothing}
            </div>`
          : nothing}
        ${!drafts && claim.judgment && visual
          ? renderVisualClaimJudgment({
              row: claim.judgment,
              busy: actions.busy || !actions.recordReview,
              feedback: actions.feedback,
              reviewScope: actions.reviewScope,
              reason: actions.reviewReason?.(claim.id) ?? '',
              changeReason: (reason) => actions.changeReviewReason?.(claim.id, reason),
              record: (verdict) => actions.recordReview?.(claim.id, verdict),
            })
          : nothing}
        ${(() => {
          const proof = actions.inlineProof?.(claim.id);
          return proof && proof !== nothing
            ? html`<div class="acceptance-claim-proof" data-testid=${`criterion-proof-${claim.id}`}>
                ${proof}
              </div>`
            : nothing;
        })()}
        ${actions.details
          ? html`<div class="acceptance-claim-details">${actions.details(claim.id)}</div>`
          : nothing}
      </li>`;
    })}
  </ul>`;
}

export function acceptanceClaimListStyles() {
  return `
    .acceptance-claim-list { ${publicationGateCssVariables('dark')} color: var(--gate-text); font-size: ${fonts.sizeMd}; line-height: 1.4; scroll-padding-block: 12px; list-style: none; margin: 0; padding: 0; }
    @media (prefers-color-scheme: light) { .acceptance-claim-list { ${publicationGateCssVariables('light')} } }
    .acceptance-claim-list li { display: grid; grid-template-columns: 50px minmax(160px, 1fr) auto auto auto; gap: ${spacing.md}; align-items: center; padding: ${spacing.sm} 0; border-top: 1px solid var(--gate-border); }
    .acceptance-claim-list .ac-id { width: auto; color: var(--gate-secondary); font-family: ${fonts.mono}; }
    .acceptance-claim-list .gate-claim-text { overflow-wrap: anywhere; color: var(--gate-text); min-width: 0; }
    .gate-claim-text .ac-text { display: block; line-height: 1.5; }
    .gate-claim-text p { margin: 0; padding: 4px 0; }
    .acceptance-claim-list .gate-state { display: inline-flex; align-items: center; gap: 6px; justify-self: start; color: var(--gate-text); font-size: ${fonts.sizeSm}; font-weight: 600; border: 0; border-radius: 999px; padding: 2px 10px; white-space: nowrap; background: var(--gate-surface); text-transform: none; cursor: default; }
    ${['proven', 'verified', 'checked', 'issue', 'pending', 'untestable'].map((tone) => `.acceptance-claim-list .gate-state[data-state="${tone}"] { color: var(--gate-${tone}); background: var(--gate-${tone}Surface); }`).join('')}
    .acceptance-claim-list .gate-state[data-state="checked"] { animation: gate-checked 0.25s ease-out; }
    @keyframes gate-checked { from { opacity: 0.5; transform: translateY(3px); } to { opacity: 1; transform: none; } }
    @media (prefers-reduced-motion: reduce) { .acceptance-claim-list .gate-state { animation: none !important; } }
    .acceptance-claim-list .gate-secondary { min-height: 44px; min-width: 44px; font: inherit; font-weight: 600; border: 1px solid var(--gate-border); border-radius: ${radii.md}; padding: ${spacing.md} ${spacing.lg}; background: var(--gate-surface); color: var(--gate-text); cursor: pointer; }
    .acceptance-claim-list .ac-focus-btn { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; transition: border-color 0.15s ease; }
    .acceptance-claim-list .ac-focus-btn:hover:not(:disabled) { border-color: var(--gate-accent); }
    .acceptance-claim-list .ac-proof-play { font-size: 0.78em; color: var(--gate-accent); line-height: 1; }
    .acceptance-claim-list button:disabled { opacity: 0.65; cursor: not-allowed; }
    .acceptance-claim-list :focus-visible { outline: 2px solid var(--gate-accent); outline-offset: 2px; }
    .acceptance-claim-list .gate-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; border: 0; }
    .criterion-draft-actions { display:flex; flex-wrap:wrap; align-items:center; gap:8px; grid-column:2 / -1; }
    .criterion-draft-actions label { display:flex; align-items:center; gap:8px; }
    .criterion-draft-actions input { font:inherit; padding:8px; color:var(--gate-text); background:var(--gate-surface); border:1px solid var(--gate-border); border-radius:6px; min-height:28px; }
    .acceptance-claim-proof { grid-column: 2 / -1; display: flex; flex-wrap: wrap; align-items: center; gap: ${spacing.sm}; min-width: 0; }
    .ac-proof-thumb { display: inline-flex; align-items: center; gap: 6px; min-height: 44px; max-width: 100%; padding: 3px 8px 3px 3px; border: 1px solid var(--gate-border); border-radius: ${radii.md}; background: var(--gate-surface); color: var(--gate-text); font: inherit; font-size: ${fonts.sizeXs}; text-align: left; cursor: pointer; transition: border-color 0.15s ease; }
    .ac-proof-thumb:hover { border-color: var(--gate-accent); }
    .ac-proof-thumb-static { cursor: default; }
    .ac-proof-thumb-static:hover { border-color: var(--gate-border); }
    .ac-proof-thumb-img { width: 56px; height: 36px; object-fit: cover; border-radius: ${radii.sm}; background: var(--gate-background); flex-shrink: 0; display: block; }
    .ac-proof-thumb-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 160px; font-family: ${fonts.mono}; color: var(--gate-secondary); }
    .ac-proof-thumb:hover .ac-proof-thumb-label { color: var(--gate-text); }
    .ac-proof-more { font-size: ${fonts.sizeXs}; font-family: ${fonts.mono}; color: var(--gate-secondary); }
    .ac-proof-clip-btn { display: inline-flex; align-items: center; gap: 6px; min-height: 44px; padding: ${spacing.xs} ${spacing.md}; border: 1px solid var(--gate-border); border-radius: ${radii.md}; background: var(--gate-surface); color: var(--gate-text); font: inherit; font-size: ${fonts.sizeSm}; font-weight: 600; white-space: nowrap; cursor: pointer; transition: border-color 0.15s ease; }
    .ac-proof-clip-btn:hover { border-color: var(--gate-accent); }
    .ac-proof-check { display: inline-flex; flex-wrap: wrap; align-items: center; gap: ${spacing.sm}; max-width: 100%; padding: 4px 8px; border: 1px solid var(--gate-border); border-radius: ${radii.md}; background: var(--gate-surface); font-size: ${fonts.sizeXs}; color: var(--gate-secondary); }
    .ac-proof-check-intent { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 280px; }
    .acceptance-claim-details { grid-column: 1 / -1; min-width: 0; }
    .acceptance-claim-details summary, .acceptance-claim-details button { min-height: 44px; min-width: 44px; cursor: pointer; }
    @media (max-width: 1000px) { .acceptance-claim-list li { grid-template-columns: 44px minmax(0,1fr) auto; gap: ${spacing.sm}; } .acceptance-claim-list li > button { grid-column: 2; justify-self: start; } }
    @media (max-width: 520px) { .acceptance-claim-list li { grid-template-columns: 40px minmax(0,1fr); } .acceptance-claim-list .gate-state { grid-column: 2; justify-self: start; } .acceptance-claim-list .visual-claim-judgment { grid-column: 2; } .ac-proof-thumb-label { max-width: 120px; } }
    ${visualClaimJudgmentStyles()}
  `;
}
