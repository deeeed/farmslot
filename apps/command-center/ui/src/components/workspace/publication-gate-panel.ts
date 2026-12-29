import { html, nothing } from 'lit';

import {
  type PublicationGateAction,
  type PublicationGateInput,
  publicationGateView,
} from '@farmslot/review-dispatch';
import { publicationGateCssVariables, skeletonTokens } from '@farmslot/theme';

import '../shared/skeleton.js';

import { fonts, radii, spacing } from '../../styles/theme-tokens.js';
import {
  acceptanceClaimListStyles,
  renderAcceptanceClaimList,
} from '../progress-tracker/acceptance-claim-list.js';

export interface PublicationGatePanelInput extends PublicationGateInput {
  busy: boolean;
  pausedReason?: string;
  pausedRetry?: () => void;
  loading?: boolean;
  loadError?: string;
  retry?: () => void;
  showClaims?: boolean;
  inlineBlockers?: boolean;
  feedback?: import('@farmslot/review-dispatch').VisualJudgmentFeedback;
  reviewReason?: (id: string) => string;
  changeReviewReason?: (id: string, reason: string) => void;
  recordReview?: (id: string, verdict: 'confirmed' | 'rejected') => void;
  refreshPackage?: () => void;
  pendingConfirm: string | null;
  reviewDisabled: boolean;
  changeReason: (reason: string) => void;
  chooseAttestation: () => void;
  chooseAcceptFindings?: () => void;
  focusClaim?: (id: string) => void | Promise<void>;
  invoke: (id: string) => void;
  requestReview: () => void;
}

export function renderPublicationGatePanel(input: PublicationGatePanelInput) {
  const view = publicationGateView(input);
  const disabled = input.busy || Boolean(input.pausedReason);
  const handled = (id: string) => input.inlineBlockers && view.blockerActionIds.includes(id);
  const renderAction = (action: PublicationGateAction) =>
    html`<button
      class="gate-secondary"
      type="button"
      data-action=${action.id}
      data-testid=${action.id === 'request-review' ? 'rdy-request-review' : nothing}
      title=${action.description ?? ''}
      ?disabled=${disabled ||
      Boolean(action.disabledReason) ||
      (action.id === 'request-review' && input.reviewDisabled)}
      @click=${() =>
        action.id === 'request-review' ? input.requestReview() : input.invoke(action.id)}
    >
      ${input.pendingConfirm === action.id ? `Confirm ${action.label}?` : action.label}
    </button>`;
  return html`<section
    class="publication-gate"
    aria-label="Publication decision"
    aria-busy=${String(Boolean(input.loading))}
    style=${`--gate-row-count:${view.claims.length}`}
  >
    ${view.warnings.map((warning) => html`<div class="gate-status" role="note">${warning}</div>`)}
    ${input.showClaims !== false && view.claims.length
      ? html`<section aria-label="Acceptance judgments">
          <h3>Acceptance judgments</h3>
          ${renderAcceptanceClaimList(view.claims, { ...input, busy: disabled })}
        </section>`
      : nothing}
    ${view.attestation && view.attesting
      ? html`<section class="gate-attestation" aria-label="Evidence attestation">
          <label
            >Reason for evidence policy attestation
            <textarea
              data-testid="evidence-attestation-reason"
              aria-label="Reason for evidence policy attestation"
              .value=${input.attestationReason ?? ''}
              ?disabled=${disabled}
              @input=${(event: Event) =>
                input.changeReason((event.target as HTMLTextAreaElement).value)}
            ></textarea>
          </label>
        </section>`
      : nothing}
    ${view.acceptFindings && view.approval?.id === view.acceptFindings.id
      ? html`<section class="gate-attestation" aria-label="Accept review findings">
          <h3>Open review findings</h3>
          <ul data-testid="accept-findings-list">
            ${view.findings.map(
              (finding) =>
                html`<li>
                  <code>${finding.file}${finding.line ? `:${finding.line}` : ''}</code>
                  ${finding.description}
                </li>`,
            )}
          </ul>
          ${view.combinedApproval
            ? html`<section aria-label="Evidence policy gaps being attested">
                <h3>Evidence policy gaps being attested</h3>
                <ul data-testid="combined-evidence-gaps">
                  ${view.evidencePolicyReasons.map((reason) => html`<li>${reason.message}</li>`)}
                </ul>
              </section>`
            : nothing}
          <label
            >${view.combinedApproval
              ? 'Reason for accepting findings and attesting evidence'
              : 'Reason for accepting these findings'}
            <textarea
              data-testid="accept-findings-reason"
              aria-label=${view.combinedApproval
                ? 'Reason for accepting findings and attesting evidence'
                : 'Reason for accepting these findings'}
              .value=${input.attestationReason ?? ''}
              ?disabled=${disabled}
              @input=${(event: Event) =>
                input.changeReason((event.target as HTMLTextAreaElement).value)}
            ></textarea>
          </label>
        </section>`
      : nothing}
    ${input.resolved
      ? nothing
      : html`<section class="gate-actions" aria-label="Publication actions">
          ${!input.inlineBlockers ||
          input.busy ||
          input.loading ||
          input.loadError ||
          input.pausedReason ||
          input.acceptingFindings ||
          input.attesting ||
          view.attesting
            ? html`<p class="gate-status" role=${input.loadError ? 'alert' : 'status'}>
                ${input.pausedReason
                  ? html`<span class="gate-status-message">${input.pausedReason}</span
                      >${input.pausedRetry
                        ? html`<button class="gate-secondary" @click=${input.pausedRetry}>
                            Retry
                          </button>`
                        : nothing}`
                  : input.loadError
                    ? html`<span class="gate-read-error" title=${input.loadError}
                          >Evidence unavailable</span
                        ><button class="gate-secondary" @click=${input.retry}>Retry</button>`
                    : input.loading
                      ? html`<farm-skeleton width="42%"></farm-skeleton>`
                      : input.busy
                        ? input.feedback
                          ? 'Saving judgment and refreshing…'
                          : 'Submitting…'
                        : view.status}
              </p>`
            : nothing}
          ${view.refreshRequired && input.refreshPackage
            ? html`<button
                class="gate-primary"
                type="button"
                ?disabled=${disabled}
                @click=${input.refreshPackage}
              >
                Refresh package
              </button>`
            : nothing}
          ${view.sendBack
            ? html`<button
                class="gate-primary"
                data-testid="gate-send-back"
                data-action=${view.sendBack.id}
                type="button"
                ?disabled=${disabled || Boolean(view.sendBack.disabledReason)}
                @click=${() => view.sendBack && input.invoke(view.sendBack.id)}
              >
                ${input.busy ? 'Sending…' : view.sendBack.label}
              </button>`
            : nothing}
          ${view.approval &&
          (!input.inlineBlockers ||
            !view.blockedReason ||
            input.acceptingFindings ||
            view.attesting)
            ? html`<button
                class="gate-primary"
                data-testid="gate-approve"
                type="button"
                ?disabled=${disabled || Boolean(view.blockedReason) || !view.approval}
                title=${view.blockedReason}
                @click=${() => view.approval && input.invoke(view.approval.id)}
              >
                ${input.busy
                  ? 'Submitting…'
                  : input.pendingConfirm === view.approval?.id
                    ? view.approval?.id === view.acceptFindings?.id
                      ? view.combinedApproval
                        ? 'Confirm findings, evidence attestation and publish?'
                        : 'Confirm accepting the findings and publish?'
                      : view.attestation
                        ? 'Confirm attestation and publish?'
                        : 'Confirm Publish?'
                    : (view.draftApprovalLabel ?? view.approval?.label ?? 'Approve publish')}
              </button>`
            : nothing}
          ${view.primaryActions.filter((action) => !handled(action.id)).map(renderAction)}
          ${view.acceptFindings &&
          view.approval?.id !== view.acceptFindings.id &&
          !handled(view.acceptFindings.id)
            ? html`<button
                class="gate-secondary"
                data-testid="gate-accept-findings"
                ?disabled=${disabled}
                title=${view.acceptFindings.description ?? ''}
                @click=${input.chooseAcceptFindings}
              >
                ${view.acceptFindings.label}
              </button>`
            : nothing}
          ${view.attestation || view.secondaryActions.length
            ? html`<details class="gate-more-actions">
                <summary>More actions</summary>
                ${view.attestation && !view.attesting
                  ? html`<button
                      class="gate-secondary"
                      title=${view.attestation.description ?? ''}
                      @click=${input.chooseAttestation}
                    >
                      Attest and publish PR
                    </button>`
                  : nothing}
                ${view.secondaryActions.map(renderAction)}
              </details>`
            : nothing}
        </section>`}
  </section>`;
}

export function publicationGatePanelStyles(scope = 'ready-workspace') {
  return `
    ready-workspace { ${publicationGateCssVariables('dark')} }
    @media (prefers-color-scheme: light) { ready-workspace { ${publicationGateCssVariables('light')} } }
    ready-workspace .publication-gate { ${publicationGateCssVariables('dark')}
      color: var(--gate-text); background: var(--gate-background);
      padding: ${spacing.md} ${spacing.lg}; border-top: 1px solid var(--gate-border);
      position: sticky; bottom: 0; z-index: 2; display: grid; gap: ${spacing.lg}; flex-shrink: 0; font-size: ${fonts.sizeMd}; line-height: 1.4;
    }
    ready-workspace .publication-gate:has(.gate-attestation) { position: static; }
    @media (prefers-color-scheme: light) { ready-workspace .publication-gate { ${publicationGateCssVariables('light')} } }
    ready-workspace .publication-gate h3, ready-workspace .publication-gate p { margin: 0; }
    ready-workspace .publication-gate h3 { font-size: ${fonts.sizeSm}; margin-bottom: ${spacing.sm}; }
    ready-workspace .gate-status { flex: 1; min-width: 120px; font-size: ${fonts.sizeMd}; font-weight: 600; }
    ${acceptanceClaimListStyles()}
    ready-workspace .gate-status { min-height:44px; display:flex; align-items:center; gap:12px; }
    ready-workspace .gate-status-message { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
    ready-workspace .gate-read-error { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
    ready-workspace .gate-claims { box-sizing:border-box; height:min(${skeletonTokens.gateViewport * 100}vh, calc(var(--gate-row-count) * ${skeletonTokens.gateRow}px)); overflow-y:auto; padding-bottom:12px; }
    ready-workspace .gate-attestation { display: grid; grid-template-columns: 1fr; gap: ${spacing.lg}; align-items: center; }
    ready-workspace .gate-attestation label { display: grid; gap: ${spacing.sm}; font-weight: 600; }
    ready-workspace .gate-more-actions summary { min-height: 44px; display: flex; align-items: center; cursor: pointer; color: var(--gate-secondary); padding: ${spacing.md}; }
    ready-workspace .gate-attestation textarea { font: inherit; min-height: 64px; padding: ${spacing.md}; color: var(--gate-text); background: var(--gate-surface); border: 1px solid var(--gate-border); border-radius: ${radii.md}; resize: vertical; }
    ready-workspace .gate-actions { display: flex; align-items: center; flex-wrap: wrap; gap: ${spacing.md}; }
    ready-workspace .gate-primary, ready-workspace .gate-secondary { min-height: 44px; min-width: 44px; font: inherit; font-weight: 600; border-radius: ${radii.md}; padding: ${spacing.md} ${spacing.lg}; cursor: pointer; }
    ready-workspace .gate-primary { border: 1px solid var(--gate-accent); background: var(--gate-accent); color: var(--gate-onAccent); }
    ready-workspace .gate-secondary { border: 1px solid var(--gate-border); background: var(--gate-surface); color: var(--gate-text); }
    ready-workspace .publication-gate button:disabled { opacity: 0.65; cursor: not-allowed; }
    ready-workspace .publication-gate :focus-visible { outline: 2px solid var(--gate-accent); outline-offset: 2px; }
    ready-workspace .rdy-review-content { flex: 1; min-height: 0; overflow: auto; }
    ready-workspace .rdy-gate-details, ready-workspace .rdy-review-content { padding: ${spacing.md} ${spacing.lg}; }
    ready-workspace .rdy-gate-details > summary, ready-workspace .rdy-review-content > summary, ready-workspace .rdy-package-details > summary { cursor: pointer; padding: ${spacing.md}; min-height: 44px; display: flex; align-items: center; }
    ready-workspace .gate-sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
    ready-workspace .rdy-tab-bar[role="tablist"] { display: flex; align-items: stretch; gap: 4px; overflow-x: auto; scrollbar-width: none; background: var(--gate-background); }
    ready-workspace .rdy-tab-bar[role="tablist"] .rdy-tab { flex: 1 0 auto; min-height: 44px; min-width: 44px; padding: 8px ${spacing.md}; white-space: nowrap; font-size: ${fonts.sizeSm}; color: var(--gate-text); border-radius: 0; border-bottom: 2px solid transparent; }
    ready-workspace .rdy-tab-bar[role="tablist"] .rdy-tab.active { border-bottom-color: var(--gate-accent); }
    ready-workspace .gate-tab-divider { flex: none; width: 1px; margin: 10px 4px; background: var(--gate-border); }
    @media (max-width: 720px) { ready-workspace .gate-attestation { grid-template-columns: 1fr; } }
  `.replaceAll('ready-workspace', scope);
}
