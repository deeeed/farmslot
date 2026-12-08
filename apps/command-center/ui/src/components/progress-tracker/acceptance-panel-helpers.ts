import { css, html, nothing, type TemplateResult, unsafeCSS } from 'lit';

import type {
  EvidenceReviewModel,
  EvidenceReviewPackageStatus,
} from '@farmslot/adapter-sdk/evidence';
import type { AcceptanceStatusLedger, PriorFamilyProof, Run } from '@farmslot/protocol';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

const NON_RECIPE_FOLLOW_UP_FLOWS = new Set(['pr-complete', 'review-pr', 'update-branch']);

export function isNonRecipeFollowUpFlow(flowType: string | undefined): boolean {
  return Boolean(flowType && NON_RECIPE_FOLLOW_UP_FLOWS.has(flowType));
}

export function shouldShowUnassessedAsNotRun(input: {
  run?: Pick<Run, 'flowType' | 'decisions' | 'engineState'> | null;
  evidenceModel?: EvidenceReviewModel | null;
  acceptanceStatus?: AcceptanceStatusLedger | null;
}): boolean {
  if (input.evidenceModel?.packageStatus?.status === 'Not run') return true;
  if (!input.run) return false;
  const hasActivePublishGate = Boolean(
    input.run.decisions?.some(
      (decision) => !decision.resolvedAt && decision.payload?.kind === 'ready',
    ),
  );
  if (hasActivePublishGate) return false;
  if (isNonRecipeFollowUpFlow(input.run.flowType)) return true;
  const hasRecipeExecution = Boolean(
    input.evidenceModel?.recording ||
    input.evidenceModel?.currentOccurrences.length ||
    input.acceptanceStatus?.criteria.length,
  );
  return !hasRecipeExecution;
}

export function renderPriorFamilyProofNotice(
  prior: PriorFamilyProof | null | undefined,
  allProven: boolean,
): TemplateResult | typeof nothing {
  if (!prior || allProven) return nothing;
  const shortRunId = prior.runId.slice(0, 8);
  const shortSha = prior.headSha ? ` @ ${prior.headSha.slice(0, 7)}` : '';
  return html`<div class="ac-prior-proof" data-testid="acceptance-prior-family-proof">
    Previously proven on
    <a href=${`#runs?run=${encodeURIComponent(prior.runId)}`}>${shortRunId}${shortSha}</a>
    (${prior.provenCount}/${prior.totalCount})
  </div>`;
}

export function renderEvidencePackageStatus(
  packageStatus: EvidenceReviewPackageStatus | null | undefined,
): TemplateResult | typeof nothing {
  if (!packageStatus) return nothing;
  return html`<div
    class="ac-package"
    data-testid="evidence-package-status"
    data-status=${packageStatus.status}
    data-tone=${packageStatus.tone}
  >
    <div class="ac-package-heading">
      <span class="ac-verdict">${packageStatus.status}</span>
      <code>${packageStatus.path}</code>
      <span>${packageStatus.summary}</span>
    </div>
    ${packageStatus.action ? html`<p>${packageStatus.action}</p>` : nothing}
    ${packageStatus.issues.length
      ? html`<details data-testid="evidence-package-details">
          <summary>Show details (${packageStatus.issues.length} issues)</summary>
          <ul>
            ${packageStatus.issues.map(
              (issue) =>
                html`<li>
                  ${issue.message}
                  <span>(${issue.count} message${issue.count === 1 ? '' : 's'})</span>
                </li>`,
            )}
          </ul>
        </details>`
      : nothing}
  </div>`;
}

export const priorFamilyProofStyles = css`
  .ac-prior-proof {
    margin-bottom: ${unsafeCSS(spacing.xs)};
    padding: 6px 10px;
    border-radius: ${unsafeCSS(radii.sm)};
    border: 1px solid
      color-mix(in srgb, ${unsafeCSS(colors.statusWarn)} 35%, ${unsafeCSS(colors.bgCardHover)});
    background: color-mix(
      in srgb,
      ${unsafeCSS(colors.statusWarn)} 10%,
      ${unsafeCSS(colors.bgSurface)}
    );
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .ac-prior-proof a {
    color: ${unsafeCSS(colors.accent)};
    font-family: ${unsafeCSS(fonts.mono)};
    text-decoration: none;
  }
  .ac-prior-proof a:hover {
    text-decoration: underline;
  }
  .ac-package[data-status='Not run'] .ac-verdict {
    color: ${unsafeCSS(colors.textSecondary)};
    border-color: currentColor;
  }
`;
