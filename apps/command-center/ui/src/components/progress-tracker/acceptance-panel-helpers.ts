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

export interface PriorFamilyProofReplayOptions {
  /** True while a prior-recipe replay is currently running. */
  running?: boolean;
  /** Error message from the most recent replay attempt, if any. */
  error?: string | null;
  /** Temporarily disables the button (e.g. actions blocked or slot unavailable). */
  disabled?: boolean;
  /** Tooltip explaining why replay is disabled, if applicable. */
  disabledReason?: string;
  /** Explicit override for whether the project supports `hooks.recipe_run` / hosted replay. */
  recipeRunSupported?: boolean;
  /** Trigger deterministic zero-LLM replay of the prior family recipe. */
  onReplay: (sourceRunId: string) => void | Promise<void>;
}

export function canShowPriorRecipeReplayButton(
  prior: PriorFamilyProof | null | undefined,
  replay: PriorFamilyProofReplayOptions | null | undefined,
): boolean {
  if (!prior?.runId || !prior.hasRecipe || !replay) return false;
  const supported = replay.recipeRunSupported ?? prior.canReplay === true;
  return Boolean(supported);
}

export function renderPriorFamilyProofNotice(
  prior: PriorFamilyProof | null | undefined,
  allProven: boolean,
  replay?: PriorFamilyProofReplayOptions | null,
): TemplateResult | typeof nothing {
  if (!prior || allProven) return nothing;
  const shortRunId = prior.runId.slice(0, 8);
  const shortSha = prior.headSha ? ` @ ${prior.headSha.slice(0, 7)}` : '';
  const showReplay = canShowPriorRecipeReplayButton(prior, replay);
  const buttonDisabled = Boolean(replay?.running || replay?.disabled);
  const buttonTitle =
    replay?.disabledReason ??
    'Replay the prior family recipe deterministically on this run (0 LLM tokens)';
  return html`<div class="ac-prior-proof" data-testid="acceptance-prior-family-proof">
    <div class="ac-prior-proof-row">
      <span class="ac-prior-proof-summary">
        Previously proven on
        <a href=${`#sessions?kind=run&run=${encodeURIComponent(prior.runId)}`}
          >${shortRunId}${shortSha}</a
        >
        (${prior.provenCount}/${prior.totalCount})
      </span>
      ${showReplay && replay
        ? html`<button
            type="button"
            class="ac-prior-replay-btn"
            data-testid="acceptance-replay-prior-recipe"
            title=${buttonTitle}
            ?disabled=${buttonDisabled}
            @click=${() => void replay.onReplay(prior.runId)}
          >
            ${replay.running ? 'Replaying prior recipe…' : 'Replay prior recipe (0 LLM)'}
          </button>`
        : nothing}
    </div>
    ${showReplay && replay?.error
      ? html`<div
          class="ac-prior-replay-error"
          role="alert"
          data-testid="acceptance-prior-replay-error"
        >
          ${replay.error}
        </div>`
      : nothing}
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
  .ac-prior-proof-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: ${unsafeCSS(spacing.sm)};
    flex-wrap: wrap;
  }
  .ac-prior-replay-btn {
    border: 1px solid
      color-mix(in srgb, ${unsafeCSS(colors.accent)} 55%, ${unsafeCSS(colors.bgCardHover)});
    border-radius: ${unsafeCSS(radii.sm)};
    background: color-mix(in srgb, ${unsafeCSS(colors.accent)} 14%, ${unsafeCSS(colors.bgCard)});
    color: ${unsafeCSS(colors.accent)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 600;
    padding: 3px 9px;
    cursor: pointer;
  }
  .ac-prior-replay-btn:hover:not(:disabled) {
    background: color-mix(in srgb, ${unsafeCSS(colors.accent)} 24%, ${unsafeCSS(colors.bgCard)});
  }
  .ac-prior-replay-btn:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .ac-prior-replay-error {
    margin-top: 4px;
    color: ${unsafeCSS(colors.statusFail)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .ac-package[data-status='Not run'] .ac-verdict {
    color: ${unsafeCSS(colors.textSecondary)};
    border-color: currentColor;
  }
`;
