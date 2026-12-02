import DOMPurify from 'dompurify';
import { html, nothing } from 'lit';
import { marked } from 'marked';

import type { EvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import {
  type BranchAffinityNudgePayload,
  ciDecisionCheckView,
  decisionArtifactBundleRef,
  DEFAULT_BRANCH,
  interactiveHandoffAllowsExtend,
  isDispatchScoreStale,
  type OutputReviewPayload,
  type PendingDecision,
  type PRStatus,
  type RecipeRunArtifactGroup,
  type ResourcePostureGateChoice,
  type Run,
  type RunDecision,
  type RunListRow,
  runOutputCloseUnavailableReason,
  type SlotPickerPayload,
  slotPickerViewModel,
  TERMINAL_RUN_STATUSES,
} from '@farmslot/protocol';
import {
  pendingResultDecision,
  type ResultDecision,
  resultDecisionView,
  runTerminalView,
} from '@farmslot/review-dispatch';

import './result-decision-panel.js';

import { colors, fonts } from '../../styles/theme-tokens.js';
import { hashParams } from '../../utils/url-state.js';
import {
  type AcceptanceEvidenceOpen,
  renderAcceptancePanel,
} from '../progress-tracker/acceptance-panel.js';
import { decisionPayloadKind } from '../shared/decision-payload-model.js';
import {
  evidenceReviewerViewFromHash,
  reviewLinkMatchesRun,
} from '../shared/evidence-reviewer-url-state.js';
import { gatewayMediaHtml } from '../shared/gateway-media-src.js';
import { slotViewHash } from '../slot-view/slot-view-url-state.js';
import { readyReviewRequestProgress } from '../workspace/ready-workspace-review-request-model.js';
import type { RecipeCompleteDetail } from '../workspace/recipe-output-panel.js';
import {
  renderWorkspaceEvidencePreview,
  type WorkspaceEvidenceComparison,
} from '../workspace/workspace-evidence-preview.js';

import { supportsDecisionAdvice } from './decision-advice-model.js';
import type { ResultDecisionActionDetail } from './result-decision-panel.js';
import {
  renderCollisionDescription,
  renderCollisionPriorRuns,
  renderReviewContinuation,
} from './run-detail-collision-renderers.js';
import { renderInteractiveHandoffGate } from './run-detail-interactive-handoff-renderers.js';
import {
  renderRunPostureGateChoices,
  type RunPostureGateState,
} from './run-detail-posture-gate-renderers.js';

/**
 * Client-side fallback help text for decision actions where the gateway didn't persist a
 * `description` on the action record. Existing pending decisions created before the gateway
 * gained the description field still show useful guidance via this lookup. New decisions
 * dispatched from the updated gateway populate `action.description` directly and bypass
 * this fallback.
 *
 * Keyed by `${decisionType}::${actionId}` — decisionType is the persisted form
 * (`engine_collision`, `engine_recipe_strategy`, …). Add entries lazily as decision UI
 * surfaces start needing operator-facing explanations.
 */
const DECISION_ACTION_FALLBACK_HELP: Record<string, string> = {
  'monitor_interactive_handoff::continue':
    'Keep watching the worker for another timeout period. Does not require SIGNAL.json.',
  'engine_collision::create-new':
    'Creates a fresh task dir with a timestamp suffix and dispatches as a new production-lane root run. Use when the prior dirs are stale/abandoned and you just want to retry from scratch — does not link to existing runs.',
  'engine_collision::start-comparison':
    'Files this run as a comparison-lane sibling of the existing family (same ticket, same family ID, new variant tag). Use when you want to A/B compare runner/model/template changes against a prior run for the same bug.',
  'engine_collision::abort':
    'Cancels the current dispatch without touching existing task dirs. Use when the collision was unexpected and you need to investigate the prior runs before re-dispatching.',
};

export function decisionActionHelp(
  decisionType: string | undefined,
  action: { id: string; description?: string },
): string {
  if (action.description) return action.description;
  if (!decisionType) return '';
  return DECISION_ACTION_FALLBACK_HELP[`${decisionType}::${action.id}`] ?? '';
}

/**
 * Graft the live `gateSummary` projection onto the pending READY (publication)
 * gate decision. The run-list payload can carry the gate-time snapshot, while
 * `decision.list` rebuilds it against the current prepared package and reviews.
 * Match by id and prefer that live projection even when a frozen summary exists.
 *
 * Scoped to `ready` only: that is the sole decision kind whose run-detail branch
 * mounts the panel. Retrospective gate summaries surface in the family /
 * retrospective view (also enriched); run-detail's retrospective branch just
 * links there, so grafting it here would be dead state.
 */
function withGraftedGateSummary(
  pending: RunDecision,
  pendingDecisions: readonly PendingDecision[],
): RunDecision {
  const payload = pending.payload;
  if (payload?.kind !== 'ready') return pending;
  const enriched = pendingDecisions.find((d) => d.id === pending.id)?.payload;
  if (enriched?.kind !== 'ready' || !enriched.gateSummary) return pending;
  const gateSummary = enriched.gateSummary;
  if (payload.prPackage?.id !== enriched.prPackage?.id) return pending;
  if (
    payload.gateSummary?.capturedAt &&
    payload.gateSummary.capturedAt > (gateSummary.capturedAt ?? '')
  ) {
    return pending;
  }
  return { ...pending, payload: { ...payload, gateSummary } };
}

export interface RunDecisionRenderContext {
  comparison?: WorkspaceEvidenceComparison;
  visualReviewMessage?: string;
  evidenceModel?: EvidenceReviewModel | null;
  openOutputReport?: () => void;
  openEvidence?: (open: AcceptanceEvidenceOpen) => void;
  allRuns: RunListRow[];
  /** Enriched `decision.list` snapshot (state.decisions) — source of lazy-backfilled gateSummary. */
  pendingDecisions: readonly PendingDecision[];
  bootstrapFailed: boolean;
  directRunRefreshFailed: boolean;
  actionsBlocked: boolean;
  pendingConfirm: string | null;
  decisionResolveError: string | null;
  recipeRuns: RecipeRunArtifactGroup[];
  selectedRecipeRunId: string;
  selectedSlotId: string | null;
  resetBranch: boolean;
  branchNudgeShowPicker: boolean;
  liveTimeoutPrStatus: PRStatus | null;
  liveTimeoutPrStatusRefreshing: boolean;
  liveTimeoutPrStatusFailed: boolean;
  isLiveTimeoutAllGreen: () => boolean;
  setSelectedSlot: (slotId: string | null, resetBranch?: boolean) => void;
  setResetBranch: (resetBranch: boolean) => void;
  setBranchNudgeShowPicker: (show: boolean) => void;
  confirmResolve: (
    runId: string,
    decision: RunDecision,
    actionId: string,
    /** Written reason for a result decision (ADR-065 Amendment 7). */
    reason?: string,
  ) => void;
  /** ADR-054 gate choice plus the Gateway's preview of its effect. */
  posture: RunPostureGateState;
  /** Why resolving is blocked by the posture choice, or null when it is not. */
  postureBlockedReason: string | null;
  selectPostureChoice: (choice: ResourcePostureGateChoice | null) => void;
  resolveSlotPick: (runId: string, decisionId: string) => void;
  resolveBranchNudgePick: (runId: string, decisionId: string) => void;
  checkInteractiveHandoffSignal: (runId: string, decision: RunDecision) => void;
  resumeStoppedWorker: (runId: string, decision: RunDecision) => void;
  handoffSignalCheckBusy: boolean;
  handoffSignalCheckError: string | null;
  handleRecipeRunArtifacts: (
    run: Run,
    detail: RecipeCompleteDetail,
    preferSelectedArtifacts: boolean,
  ) => void;
}

export function publicationGateWaitingTitle(decision: Pick<RunDecision, 'actions'>): string {
  const ids = new Set((decision.actions ?? []).map((action) => action.id));
  if (ids.has('continue-review-fix')) return 'Review found issues';
  if (ids.has('approve-publish-unresolved')) return 'Publication gate: review blocked';
  if (ids.has('approve-publish') || ids.has('ready')) {
    return 'Worker finished — verify before marking ready';
  }
  if (ids.has('request-review')) return 'Publication gate — review required';
  return 'Action required';
}

/** Inspect a retained gate without reopening its decision or running slot recovery. */
export function retainedEvidenceGate(
  run: Pick<Run, 'status' | 'decisions'>,
): RunDecision | undefined {
  if (
    !TERMINAL_RUN_STATUSES.includes(run.status) ||
    run.decisions.some((decision) => !decision.resolvedAt)
  )
    return undefined;
  return [...run.decisions]
    .reverse()
    .find((decision) => decision.resolvedAt && decision.payload?.kind === 'ready');
}

/** The output review's evidence: per-AC comparison or the acceptance panel. */
function renderOutputEvidence(run: Run, context: RunDecisionRenderContext) {
  return html`${context.visualReviewMessage
    ? html`<p role="status">${context.visualReviewMessage}</p>`
    : nothing}
  ${context.comparison
    ? renderWorkspaceEvidencePreview({
        title: 'Compare by AC',
        items: [],
        comparison: context.comparison,
      })
    : context.evidenceModel
      ? renderAcceptancePanel(
          { schemaVersion: 1, criteria: [] },
          {
            evidenceModel: context.evidenceModel,
            openEvidence: context.openEvidence,
            evidenceHref: (path) => `#run/${run.id}?artifact=${encodeURIComponent(path)}`,
          },
        )
      : nothing}`;
}

export function outputReportHref(
  runId: string,
  reportPath: string,
  pin?: { decisionId?: string; bundleDigest?: string },
): string {
  const params = new URLSearchParams({
    artifactRun: runId,
    artifact: reportPath,
  });
  if (pin?.decisionId) params.set('snapshotDecision', pin.decisionId);
  if (pin?.bundleDigest) params.set('snapshotBundle', pin.bundleDigest);
  return `#run/${runId}?${params.toString()}`;
}

function renderReadReportLink(
  run: Run,
  reportPath: string,
  context: RunDecisionRenderContext,
  pin?: { decisionId?: string; bundleDigest?: string },
) {
  return html`<a
    class="evidence-link"
    href=${outputReportHref(run.id, reportPath, pin)}
    @click=${(event: MouseEvent) => {
      if (context.openOutputReport) {
        event.preventDefault();
        context.openOutputReport();
      }
    }}
    >Read report</a
  >`;
}

/**
 * A run held `needs-decision` (ADR-065 Amendment 7). Its result decision comes first;
 * the held output review is only the evidence and override panel under it.
 */
function renderResultDecisionSection(
  run: Run,
  decision: ResultDecision,
  context: RunDecisionRenderContext,
) {
  const outputReview = run.decisions.find(
    (item) => item.id === decision.payload.outputReviewDecisionId,
  );
  return html`<section class="gate-section" data-testid="result-decision-gate">
    <div class="gate-header"><div class="gate-title">Needs decision</div></div>
    <div class="gate-body">
      ${renderRunPostureGateChoices({
        state: context.posture,
        disabled: context.actionsBlocked,
        onSelect: (choice) => context.selectPostureChoice(choice),
        run,
      })}
      <result-decision-panel
        .view=${resultDecisionView(decision)}
        ?blocked=${context.actionsBlocked}
        .blockedReason=${context.postureBlockedReason}
        .confirming=${context.pendingConfirm}
        @result-decision-action=${(event: CustomEvent<ResultDecisionActionDetail>) =>
          context.confirmResolve(run.id, decision, event.detail.actionId, event.detail.reason)}
      ></result-decision-panel>
      ${outputReview?.payload?.kind === 'output-review'
        ? html`<div class="evidence-actions result-links">
              ${renderReadReportLink(run, outputReview.payload.reportPath, context)}
            </div>
            <details class="result-evidence" data-testid="result-decision-evidence">
              <summary>Run evidence</summary>
              ${renderOutputEvidence(run, context)}
            </details>`
        : nothing}
      ${context.decisionResolveError
        ? html`<p role="alert">${context.decisionResolveError}</p>`
        : nothing}
    </div>
  </section>`;
}

function normalizeBundleDigest(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim().toLowerCase();
  if (!trimmed) return undefined;
  return trimmed.startsWith('sha256:') ? trimmed.slice('sha256:'.length) : trimmed;
}

export type LinkedRunEvidencePin =
  | { status: 'ready'; decision: RunDecision; bundleDigest?: string }
  | { status: 'review'; decision: RunDecision; bundleDigest?: string }
  | {
      status: 'output-review';
      decision: RunDecision & { payload: OutputReviewPayload };
      bundleDigest?: string;
    }
  | { status: 'run-output'; bundleDigest: string }
  | { status: 'unavailable'; reason: string };

function decisionBundleDigest(decision: RunDecision, run: Pick<Run, 'output'>): string | undefined {
  return normalizeBundleDigest(decisionArtifactBundleRef(run, decision.payload)?.bundleDigest);
}

/**
 * Resolve explicit `snapshotDecision`/`snapshotBundle` (and `reviewDecision`) pins from the run
 * detail URL. Dedicated snapshot params stay isolated from viewer-owned params (such as Search
 * contents `artifactBundle` file previews or evidence reviewer state). Undefined means no explicit
 * pin was requested. Unavailable means the link named a decision or bundle that does not exist or
 * conflicts on this run.
 */
export function linkedRunEvidencePin(
  run: Pick<Run, 'id' | 'decisions' | 'output' | 'artifactBundle'>,
  hash = typeof location === 'undefined' ? '' : location.hash,
): LinkedRunEvidencePin | undefined {
  if (!reviewLinkMatchesRun(run.id, hash)) return undefined;
  const params = hashParams(hash);
  const selectedDecision =
    params.get('snapshotDecision')?.trim() ||
    evidenceReviewerViewFromHash(hash)?.decisionId ||
    params.get('reviewDecision')?.trim() ||
    undefined;
  const requestedBundle = normalizeBundleDigest(params.get('snapshotBundle'));
  if (!selectedDecision && !requestedBundle) return undefined;

  const pending = run.decisions.find((decision) => !decision.resolvedAt);

  if (selectedDecision) {
    const decision = run.decisions.find((candidate) => candidate.id === selectedDecision);
    if (!decision || (!decision.resolvedAt && decision !== pending)) {
      return {
        status: 'unavailable',
        reason: 'The pinned decision in this link is unavailable.',
      };
    }
    const bundle = decisionBundleDigest(decision, run);
    if (decision.payload?.kind === 'ready') {
      if (requestedBundle && bundle !== requestedBundle) {
        return {
          status: 'unavailable',
          reason: 'The pinned evidence bundle does not match this publication gate.',
        };
      }
      return {
        status: 'ready',
        decision,
        ...(requestedBundle || bundle ? { bundleDigest: requestedBundle ?? bundle } : {}),
      };
    }
    if (decision.payload?.kind === 'review') {
      if (requestedBundle && bundle !== requestedBundle) {
        return {
          status: 'unavailable',
          reason: 'The pinned evidence bundle does not match this review decision.',
        };
      }
      if (!bundle) {
        return {
          status: 'unavailable',
          reason: 'The pinned review snapshot has no retained artifact bundle.',
        };
      }
      return {
        status: 'review',
        decision,
        bundleDigest: requestedBundle ?? bundle,
      };
    }
    if (decision.payload?.kind === 'output-review') {
      if (requestedBundle && bundle !== requestedBundle) {
        return {
          status: 'unavailable',
          reason: 'The pinned evidence bundle does not match this output review.',
        };
      }
      return {
        status: 'output-review',
        decision: decision as RunDecision & { payload: OutputReviewPayload },
        ...(requestedBundle || bundle ? { bundleDigest: requestedBundle ?? bundle } : {}),
      };
    }
    return {
      status: 'unavailable',
      reason: 'The pinned decision in this link is unavailable.',
    };
  }

  // Bundle-only link (`snapshotBundle=<digest>` without a decision pin):
  // bind to the exact decision or retained run bundle carrying that digest, never falling back after recapture.
  for (let i = run.decisions.length - 1; i >= 0; i -= 1) {
    const decision = run.decisions[i]!;
    if (!decision.resolvedAt && decision !== pending) continue;
    const bundle = decisionBundleDigest(decision, run);
    if (bundle !== requestedBundle) continue;
    if (decision.payload?.kind === 'ready') {
      return { status: 'ready', decision, bundleDigest: requestedBundle };
    }
    if (decision.payload?.kind === 'review') {
      return { status: 'review', decision, bundleDigest: requestedBundle };
    }
    if (decision.payload?.kind === 'output-review') {
      return {
        status: 'output-review',
        decision: decision as RunDecision & { payload: OutputReviewPayload },
        bundleDigest: requestedBundle,
      };
    }
  }
  if (
    normalizeBundleDigest(run.artifactBundle?.bundleDigest) === requestedBundle ||
    normalizeBundleDigest(run.output?.artifactBundle?.bundleDigest) === requestedBundle
  ) {
    return { status: 'run-output', bundleDigest: requestedBundle! };
  }
  return {
    status: 'unavailable',
    reason: 'The pinned evidence bundle in this link is no longer available on this run.',
  };
}

/** Undefined lets the normal gate selection run. Null is an explicit missing or non-publication pin. */
export function linkedPublicationGate(
  run: Pick<Run, 'id' | 'decisions' | 'output' | 'artifactBundle'>,
  hash = typeof location === 'undefined' ? '' : location.hash,
): RunDecision | null | undefined {
  const pin = linkedRunEvidencePin(run, hash);
  if (!pin) return undefined;
  if (pin.status === 'ready') return pin.decision;
  if (pin.status === 'unavailable' || pin.status === 'run-output' || pin.status === 'review') {
    return null;
  }
  return undefined;
}

/**
 * Whether the gate section mounts the publication gate (open or saved), which
 * then owns review links: the same branches renderRunGateSection takes.
 */
export function runMountsPublicationGate(
  run: Pick<Run, 'id' | 'status' | 'decisions' | 'output' | 'artifactBundle'>,
): boolean {
  const pin = linkedRunEvidencePin(run);
  if (pin) return pin.status === 'ready';
  if (pendingResultDecision(run)) return false;
  const pending = run.decisions.find((decision) => !decision.resolvedAt);
  return pending
    ? decisionPayloadKind(pending.payload) === 'ready'
    : Boolean(retainedEvidenceGate(run));
}

function renderOutputReviewDecisionSection(
  run: Run,
  decision: RunDecision & { payload: OutputReviewPayload },
  context: RunDecisionRenderContext,
) {
  const isResolved = Boolean(decision.resolvedAt);
  const activePin = linkedRunEvidencePin(run);
  const bundleDigest =
    (activePin?.status === 'output-review' ? activePin.bundleDigest : undefined) ??
    decisionBundleDigest(decision, run);
  const reportPin =
    isResolved || activePin?.status === 'output-review'
      ? { decisionId: decision.id, ...(bundleDigest ? { bundleDigest } : {}) }
      : undefined;
  return html`<section
    class="gate-section"
    data-testid=${isResolved ? 'retained-output-review-gate' : 'output-review-gate'}
  >
    <div class="gate-header">
      <div class="gate-title">${isResolved ? 'Saved output review' : 'Review run output'}</div>
    </div>
    ${isResolved
      ? html`<p class="gate-description">
          Read-only · ${decision.resolvedAction ?? 'resolved'} · ${decision.resolvedAt}
        </p>`
      : html`<p class="gate-description">${decision.description}</p>`}
    <p>
      ${isResolved
        ? 'Recorded output review snapshot.'
        : `Read the report, then close execution when no more work is planned. The recorded ${run.metrics.outcome ?? 'unknown'} result and any gaps remain unchanged.`}
    </p>
    <p>Report snapshot ${decision.payload.manifestDigest}</p>
    ${renderOutputEvidence(run, context)}
    <div class="evidence-actions">
      ${renderReadReportLink(run, decision.payload.reportPath, context, reportPin)}
      ${!isResolved
        ? html`<button
              class="gate-action-btn evidence-link"
              data-testid="close-run-output"
              title=${runOutputCloseUnavailableReason(run) ??
              'Close execution without approving a release'}
              ?disabled=${context.actionsBlocked || Boolean(runOutputCloseUnavailableReason(run))}
              @click=${() => context.confirmResolve(run.id, decision, 'close-run')}
            >
              Close run
            </button>
            <button
              class="gate-action-btn evidence-link"
              ?disabled=${context.actionsBlocked || Boolean(run.output?.captureError)}
              @click=${() => context.confirmResolve(run.id, decision, 'mark-reviewed')}
            >
              Mark reviewed
            </button>`
        : nothing}
    </div>
    ${context.decisionResolveError
      ? html`<p role="alert">${context.decisionResolveError}</p>`
      : nothing}
  </section>`;
}

export function renderRunGateSection(run: Run, context: RunDecisionRenderContext) {
  const pin = linkedRunEvidencePin(run);
  if (pin?.status === 'unavailable')
    return html`<p role="status" data-testid="pinned-evidence-unavailable">${pin.reason}</p>`;
  // A bundle-only pin matching a retained run capture without a gate must never mount an
  // unrelated pending or saved gate on the same run.
  if (pin?.status === 'run-output') return nothing;
  if (pin?.status === 'output-review')
    return renderOutputReviewDecisionSection(run, pin.decision, context);
  if (pin?.status === 'review' && pin.decision.resolvedAt) {
    return html`<section class="gate-section" data-testid="retained-review-gate">
      <details open>
        <summary data-testid="open-retained-review">Saved review decision</summary>
        <p class="gate-description">
          Read-only · ${pin.decision.resolvedAction ?? 'resolved'} · ${pin.decision.resolvedAt}
        </p>
        <review-workspace
          .runId=${run.id}
          .decision=${pin.decision}
          .run=${run}
          .recipeRuns=${context.recipeRuns}
          selectedRecipeRunId=${context.selectedRecipeRunId}
        ></review-workspace>
      </details>
    </section>`;
  }
  const linked = pin?.status === 'ready' || pin?.status === 'review' ? pin.decision : undefined;
  const retained =
    linked?.resolvedAt && pin?.status === 'ready'
      ? linked
      : !linked
        ? retainedEvidenceGate(run)
        : undefined;
  if (retained)
    return html`<section class="gate-section" data-testid="retained-evidence-gate">
      <details open>
        <summary data-testid="open-retained-evidence">Review saved gate evidence</summary>
        <p class="gate-description">
          Read-only · ${retained.resolvedAction ?? 'resolved'} · ${retained.resolvedAt}
        </p>
        <ready-workspace
          .runId=${run.id}
          .decision=${retained}
          .run=${run}
          .recipeRuns=${context.recipeRuns}
          selectedRecipeRunId=${context.selectedRecipeRunId}
          .hideRecipeTab=${true}
        ></ready-workspace>
      </details>
    </section>`;
  const result = linked ? undefined : pendingResultDecision(run);
  if (result) return renderResultDecisionSection(run, result, context);
  // Show gate section for ANY unresolved decision (not just ones with payload).
  const rawPending = linked ?? run.decisions.find((d) => !d.resolvedAt);
  if (!rawPending) {
    const progress = readyReviewRequestProgress(run);
    return progress
      ? html`<section class="gate-section" role="status" data-testid="rdy-review-progress">
          ${progress}
        </section>`
      : nothing;
  }
  const pending = withGraftedGateSummary(rawPending, context.pendingDecisions);

  if (pending.payload?.kind === 'output-review') {
    return renderOutputReviewDecisionSection(
      run,
      pending as RunDecision & { payload: OutputReviewPayload },
      context,
    );
  }

  const kind = decisionPayloadKind(pending.payload);
  const isReview = kind === 'review';
  const isReady = kind === 'ready';
  const isSlotPicker = kind === 'slot_picker';
  const isBranchNudge = kind === 'branch_affinity_nudge';
  const isCollision = pending.type === 'engine_collision';
  const isReviewContinuation = pending.type === 'engine_review_continuation';
  const isInteractiveHandoff = pending.type === 'monitor_interactive_handoff';
  const isRetrospective = pending.type === 'retrospective' || kind === 'retrospective';
  const hasPayload = isReview || isReady;
  const retrospectiveHref = `#family/${run.familyId}?run=${encodeURIComponent(run.id)}`;

  const recoveredTimeout = pending.type === 'ci_ci_timeout' && context.isLiveTimeoutAllGreen();
  const title = isReview
    ? 'Review ready for your decision'
    : isReady
      ? publicationGateWaitingTitle(pending)
      : isSlotPicker
        ? 'No suitable slot — pick one'
        : isBranchNudge
          ? "Worker on this PR's branch is busy — choose how to dispatch"
          : isCollision
            ? 'Task dir collision — prior runs exist'
            : isReviewContinuation
              ? 'Prior review found — choose how to continue'
              : isInteractiveHandoff
                ? run.transport === 'native'
                  ? 'Worker needs attention'
                  : 'Interactive handoff — not publication gate'
                : isRetrospective
                  ? 'Retrospective ready for review'
                  : recoveredTimeout
                    ? 'CI timeout recovered'
                    : 'Action required';
  const retrospectivePayload = isRetrospective
    ? (pending.payload as
        | {
            whatThisIs?: string;
            outcome?: string;
            ciWatch?: { result?: string; passed?: number; total?: number };
          }
        | undefined)
    : undefined;
  const terminalTarget = runTerminalView(run).target;

  return html`
    <div
      class=${`gate-section ${isReview ? 'review-gate' : ''} ${isReady || isReviewContinuation ? 'ready-gate' : ''}`}
    >
      <div class="gate-header">
        <span class="gate-icon">!</span>
        <div style="flex:1">
          <div class="gate-title">${title}</div>
          ${isInteractiveHandoff && run.mode
            ? html`<div
                style="font-size:${fonts.sizeXs}; color:${colors.textMuted}; margin-top:4px"
              >
                Mode: ${run.mode}.
                ${run.transport === 'native'
                  ? 'Resume the saved conversation, or check whether the task is complete.'
                  : interactiveHandoffAllowsExtend(pending)
                    ? 'Finish in the slot, or extend monitoring without SIGNAL.json.'
                    : 'Finish in the slot, then check SIGNAL.json to resume.'}
              </div>`
            : nothing}
        </div>
        ${isRetrospective
          ? html` <a class="gate-slot-link" href=${retrospectiveHref}>Open retrospective</a> `
          : run.slotId
            ? html`
                <a
                  class="gate-slot-link"
                  href=${slotViewHash({
                    slotId: terminalTarget?.slotId || run.slotId,
                    runId: run.id,
                    contextId: terminalTarget?.contextId,
                  })}
                  >Open in Slot View</a
                >
              `
            : nothing}
      </div>
      ${context.decisionResolveError
        ? html`<p role="alert" data-decision-resolve-error>${context.decisionResolveError}</p>`
        : nothing}
      ${supportsDecisionAdvice(pending) && !context.actionsBlocked && !recoveredTimeout
        ? html`<decision-advice-panel
            .runId=${run.id}
            .decision=${pending}
            .snapshotKey=${JSON.stringify([
              run.id,
              pending.id,
              pending.createdAt,
              pending.description,
              pending.resolvedAt,
              pending.actions.map((a) => [a.id, a.label, a.description]),
            ])}
          ></decision-advice-panel>`
        : nothing}
      ${hasPayload && context.actionsBlocked && !isReady && !isReview
        ? html`
            <div class="gate-body">
              <div class="gate-description">
                ${context.bootstrapFailed
                  ? 'Run refresh failed. Cached gate data is visible, but actions are paused until the run snapshot refreshes.'
                  : context.directRunRefreshFailed
                    ? 'Run refresh failed. Cached gate data is visible, but actions are paused until the direct run refresh succeeds.'
                    : 'Reconnecting. Cached gate data is visible, but actions are paused until the run snapshot refreshes.'}
              </div>
            </div>
          `
        : hasPayload
          ? html`
              <div class="gate-workspace">
                ${renderRunPostureGateChoices({
                  state: context.posture,
                  disabled: context.actionsBlocked,
                  onSelect: (choice) => context.selectPostureChoice(choice),
                  run,
                })}
                ${isReview
                  ? html`
                      <review-workspace
                        .run=${run}
                        .showHistory=${false}
                        .workspaceView=${Boolean(run.reviewWorkspace)}
                        .runId=${run.id}
                        .decision=${pending}
                        slotId=${run.slotId ?? ''}
                        branch=${run.branch ?? ''}
                        .resourcePosture=${context.posture.choice}
                        .postureBlockedReason=${context.postureBlockedReason}
                      ></review-workspace>
                    `
                  : html`
                      <div class="gate-workspace">
                        <ready-workspace
                          .runId=${run.id}
                          .actionsBlocked=${context.actionsBlocked}
                          .loadError=${context.bootstrapFailed || context.directRunRefreshFailed
                            ? 'Run refresh failed'
                            : ''}
                          .decision=${pending}
                          .run=${run}
                          .recipeRuns=${context.recipeRuns}
                          selectedRecipeRunId=${context.selectedRecipeRunId}
                          slotId=${run.slotId ?? ''}
                          branch=${run.branch ?? ''}
                          runner=${run.metrics.runner ?? ''}
                          .resourcePosture=${context.posture.choice}
                          .postureBlockedReason=${context.postureBlockedReason}
                          @recipe-complete=${(event: CustomEvent<RecipeCompleteDetail>) =>
                            context.handleRecipeRunArtifacts(run, event.detail, true)}
                          @recipe-artifacts-request=${(event: CustomEvent<RecipeCompleteDetail>) =>
                            context.handleRecipeRunArtifacts(run, event.detail, false)}
                        ></ready-workspace>
                      </div>
                    `}
              </div>
            `
          : isRetrospective
            ? html`
                <div class="gate-body">
                  <div class="gate-description md-body">
                    <p>
                      ${retrospectivePayload?.whatThisIs ??
                      'This completed run has a retrospective decision. Open the retrospective view to inspect the run evidence and decide whether it should feed the self-improvement loop.'}
                    </p>
                    ${retrospectivePayload?.outcome || retrospectivePayload?.ciWatch
                      ? html`
                          <p>
                            ${retrospectivePayload?.outcome
                              ? html`Outcome: <strong>${retrospectivePayload.outcome}</strong>`
                              : nothing}
                            ${retrospectivePayload?.ciWatch
                              ? html`
                                  ${retrospectivePayload?.outcome ? html`<br />` : nothing} CI
                                  Watch:
                                  <strong
                                    >${retrospectivePayload.ciWatch.result ??
                                    'unknown'}${retrospectivePayload.ciWatch.total != null
                                      ? ` · ${retrospectivePayload.ciWatch.passed ?? 0}/${retrospectivePayload.ciWatch.total} passed`
                                      : ''}</strong
                                  >
                                `
                              : nothing}
                          </p>
                        `
                      : nothing}
                    ${pending.description
                      ? html`
                          <details>
                            <summary>Run summary</summary>
                            ${gatewayMediaHtml(
                              DOMPurify.sanitize(
                                marked.parse(pending.description, { async: false }) as string,
                              ),
                            )}
                          </details>
                        `
                      : nothing}
                  </div>
                  <div class="gate-actions">
                    <a
                      class="gate-action-btn"
                      style="background:${colors.accent}; border-color:${colors.accent}; color:#fff; text-decoration:none"
                      href=${retrospectiveHref}
                    >
                      Open retrospective to decide
                    </a>
                  </div>
                </div>
              `
            : isSlotPicker
              ? html`
                  <div class="gate-body">
                    <div class="gate-description md-body">
                      ${gatewayMediaHtml(
                        DOMPurify.sanitize(
                          marked.parse(pending.description ?? '', { async: false }) as string,
                        ),
                      )}
                    </div>
                    ${renderSlotPicker(run, pending, context)}
                  </div>
                `
              : isBranchNudge
                ? html`
                    <div class="gate-body">
                      <div class="gate-description md-body">
                        ${gatewayMediaHtml(
                          DOMPurify.sanitize(
                            marked.parse(pending.description ?? '', { async: false }) as string,
                          ),
                        )}
                      </div>
                      ${renderBranchAffinityNudge(run, pending, context)}
                    </div>
                  `
                : isInteractiveHandoff
                  ? renderInteractiveHandoffGate(run, pending, {
                      actionsBlocked: context.actionsBlocked,
                      pendingConfirm: context.pendingConfirm,
                      signalCheckBusy: context.handoffSignalCheckBusy,
                      signalCheckError: context.handoffSignalCheckError,
                      confirmResolve: context.confirmResolve,
                      checkSignalAndResume: context.checkInteractiveHandoffSignal,
                      resumeStoppedWorker: context.resumeStoppedWorker,
                      posture: context.posture,
                      postureBlockedReason: context.postureBlockedReason,
                      selectPostureChoice: context.selectPostureChoice,
                    })
                  : html`
                      <div class="gate-body">
                        ${pending.type === 'ci_ci_timeout'
                          ? renderCITimeoutDecisionDescription(pending, context)
                          : isCollision
                            ? renderCollisionDescription(pending, run.project, context.allRuns)
                            : html`
                                <div class="gate-description md-body">
                                  ${gatewayMediaHtml(
                                    DOMPurify.sanitize(
                                      marked.parse(pending.description ?? '', {
                                        async: false,
                                      }) as string,
                                    ),
                                  )}
                                </div>
                              `}
                        ${renderCIDecisionChecks(pending, run, context)}
                        ${isCollision
                          ? renderCollisionPriorRuns(pending, context.allRuns)
                          : isReviewContinuation
                            ? renderReviewContinuation(pending)
                            : nothing}
                        ${recoveredTimeout
                          ? html`
                              <div
                                class="gate-description"
                                style="padding-top:0; margin-bottom:0; color:${colors.textMuted}; font-size:${fonts.sizeXs}"
                              >
                                Resuming CI-watch automatically because the current watched checks
                                are green.
                              </div>
                            `
                          : html`
                              ${renderRunPostureGateChoices({
                                state: context.posture,
                                disabled: context.actionsBlocked,
                                onSelect: (choice) => context.selectPostureChoice(choice),
                                run,
                              })}
                              <div class="gate-actions">
                                ${pending.actions.map((a) => {
                                  const confirming = context.pendingConfirm === a.id;
                                  const help = decisionActionHelp(pending.type, a);
                                  return html`
                                    <div class="gate-action-cell">
                                      <button
                                        class="gate-action-btn ${confirming
                                          ? 'gate-confirming'
                                          : ''}"
                                        style="${confirming
                                          ? ''
                                          : a.style === 'primary'
                                            ? `background:${colors.accent}; border-color:${colors.accent}; color:#fff`
                                            : a.style === 'danger'
                                              ? `border-color:${colors.statusFail}; color:${colors.statusFail}`
                                              : `border-color:${colors.textMuted}; color:${colors.textMuted}`}"
                                        ?disabled=${context.actionsBlocked ||
                                        context.postureBlockedReason !== null}
                                        title=${context.postureBlockedReason ?? help}
                                        @click=${() =>
                                          context.confirmResolve(run.id, pending, a.id)}
                                      >
                                        ${confirming ? `Confirm ${a.label}?` : a.label}
                                      </button>
                                      ${help
                                        ? html`<div class="gate-action-help">${help}</div>`
                                        : nothing}
                                    </div>
                                  `;
                                })}
                              </div>
                            `}
                      </div>
                    `}
    </div>
  `;
}

function renderCIDecisionChecks(
  decision: RunDecision,
  run: Run,
  context: RunDecisionRenderContext,
) {
  const timeout = decision.type === 'ci_ci_timeout';
  const view = ciDecisionCheckView({
    decision,
    pr: run.prNumber,
    current: timeout ? context.liveTimeoutPrStatus : null,
    currentState: !timeout
      ? 'not-requested'
      : context.liveTimeoutPrStatusRefreshing
        ? 'loading'
        : context.liveTimeoutPrStatusFailed
          ? 'error'
          : context.liveTimeoutPrStatus
            ? 'ready'
            : 'loading',
  });
  if (!view) return nothing;
  return html`<div class="gate-description" data-testid="decision-ci-context">
    ${[view.snapshot, view.current].map((group) =>
      group
        ? html`<section>
            <strong>${group.label}</strong>
            <p>Fetched: ${group.age}${group.note ? ` · ${group.note}` : ''}</p>
            ${group.state === 'available' && !group.rows.length
              ? html`<p>No checks reported.</p>`
              : nothing}
            ${group.rows.map(
              (check) =>
                html`<p>
                  <strong>${check.name}</strong><br />
                  Status: ${check.status} · Conclusion: ${check.conclusion} · Check activity:
                  ${check.age}
                  ${check.detailsUrl
                    ? html` ·
                        <a href=${check.detailsUrl} target="_blank" rel="noopener noreferrer"
                          >Open check</a
                        >`
                    : ' · Link: Not recorded'}
                </p>`,
            )}
          </section>`
        : nothing,
    )}
  </div>`;
}

function renderCITimeoutDecisionDescription(
  decision: RunDecision,
  context: RunDecisionRenderContext,
) {
  const live = context.liveTimeoutPrStatus;
  const liveSummary = live?.checkSummary;
  const liveLabel = liveSummary
    ? `${liveSummary.passed}/${liveSummary.total} passed${liveSummary.failed ? ` · ${liveSummary.failed} failed` : ''}${liveSummary.pending ? ` · ${liveSummary.pending} pending` : ''}`
    : context.liveTimeoutPrStatusRefreshing
      ? 'Refreshing current GitHub checks…'
      : context.liveTimeoutPrStatusFailed
        ? 'Current GitHub checks could not be refreshed'
        : 'Current GitHub checks have not loaded yet';
  const liveColor = liveSummary?.failed
    ? colors.statusFail
    : liveSummary?.pending
      ? colors.statusWarn
      : liveSummary?.total
        ? colors.statusOk
        : colors.textMuted;
  const description = decision.description ?? '';

  return html`
    <div class="gate-description">
      <div style="display:grid; gap:10px">
        <div>
          <div
            style="color:${colors.textMuted}; font-size:${fonts.sizeXs}; text-transform:uppercase; margin-bottom:4px"
          >
            Current GitHub status
          </div>
          <div style="color:${liveColor}; font-weight:700">${liveLabel}</div>
          ${live?.recommendation
            ? html`
                <div style="color:${colors.textMuted}; font-size:${fonts.sizeXs}; margin-top:2px">
                  ${live.recommendation}
                </div>
              `
            : nothing}
        </div>
        <div>
          <div
            style="color:${colors.textMuted}; font-size:${fonts.sizeXs}; text-transform:uppercase; margin-bottom:4px"
          >
            Monitor reason
          </div>
          <pre style="white-space:pre-wrap; margin:0">${description}</pre>
        </div>
        ${liveSummary?.total &&
        liveSummary.passed > 0 &&
        !liveSummary.failed &&
        !liveSummary.pending
          ? html`
              <div style="color:${colors.textMuted}; font-size:${fonts.sizeXs}">
                The timeout decision was created from the older monitor snapshot above; the current
                check state is green.
              </div>
            `
          : nothing}
      </div>
    </div>
  `;
}

function renderSlotPicker(run: Run, decision: RunDecision, context: RunDecisionRenderContext) {
  const payload = decision.payload as SlotPickerPayload;
  const {
    candidates: freeOnes,
    unavailableCount,
    selectedSlotId,
  } = slotPickerViewModel(payload, context.selectedSlotId);

  return html`
    <style>
      .sp-list {
        margin: 8px 0;
      }
      .sp-slot {
        display: grid;
        grid-template-columns: 1fr 80px 120px 100px;
        align-items: center;
        gap: 8px;
        padding: 6px 12px;
        border-bottom: 1px solid ${colors.bgCard};
        cursor: pointer;
        border-left: 3px solid transparent;
      }
      .sp-slot:hover {
        background: ${colors.bgSurface};
      }
      .sp-slot.selected {
        border-left-color: ${colors.accent};
        background: ${colors.accent}11;
      }
      .sp-slot.busy {
        opacity: 0.4;
        cursor: default;
      }
      .sp-name {
        font-weight: 600;
        font-size: 12px;
      }
      .sp-branch {
        font-size: 11px;
        color: ${colors.textMuted};
      }
      .sp-branch.stale {
        color: ${colors.statusFail};
      }
      .sp-score {
        font-weight: 700;
        font-size: 13px;
        text-align: right;
      }
      .sp-score.good {
        color: ${colors.statusOk};
      }
      .sp-score.bad {
        color: ${colors.statusFail};
      }
      .sp-lifecycle {
        font-size: 10px;
        padding: 1px 6px;
        border-radius: 3px;
      }
      .sp-actions {
        display: flex;
        gap: 8px;
        margin-top: 12px;
        align-items: center;
      }
      .sp-reset-label {
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 11px;
        color: ${colors.textMuted};
        margin-left: 12px;
      }
      .sp-reset-label input {
        accent-color: ${colors.accent};
      }
    </style>
    <div class="sp-list">
      ${freeOnes.map((c) => {
        const isStale = isDispatchScoreStale(c.score);
        const selected = selectedSlotId === c.slotId;
        return html`
          <div
            class="sp-slot ${selected ? 'selected' : ''}"
            @click=${() => {
              context.setSelectedSlot(c.slotId, isStale);
            }}
          >
            <div>
              <div class="sp-name">${c.slotId}</div>
              <div class="sp-branch ${isStale ? 'stale' : ''}">${c.branch || DEFAULT_BRANCH}</div>
            </div>
            <div class="sp-score ${isDispatchScoreStale(c.score) ? 'bad' : 'good'}">${c.score}</div>
            <div class="sp-lifecycle">${c.lifecycle}</div>
            <div style="font-size:10px;color:${colors.textMuted}">${c.machine}</div>
          </div>
        `;
      })}
      ${unavailableCount > 0
        ? html`
            <div style="font-size:10px;color:${colors.textMuted};padding:8px 12px">
              ${unavailableCount} busy/disabled slot(s) not shown
            </div>
          `
        : nothing}
    </div>
    <div class="sp-actions">
      <button
        class="gate-action-btn"
        style="background:${colors.accent}; border-color:${colors.accent}; color:#fff"
        ?disabled=${!selectedSlotId || context.actionsBlocked}
        @click=${() => context.resolveSlotPick(run.id, decision.id)}
      >
        ${selectedSlotId ? `Use ${selectedSlotId}` : 'Select a slot'}
      </button>
      ${context.selectedSlotId && context.resetBranch
        ? html`
            <label class="sp-reset-label">
              <input
                type="checkbox"
                .checked=${context.resetBranch}
                @change=${(e: Event) => {
                  context.setResetBranch((e.target as HTMLInputElement).checked);
                }}
              />
              Reset to main first
            </label>
          `
        : nothing}
      <button
        class="gate-action-btn"
        style="border-color:${colors.statusFail}; color:${colors.statusFail}; margin-left:auto"
        ?disabled=${context.actionsBlocked}
        @click=${() => context.confirmResolve(run.id, decision, 'abort')}
      >
        Abort Run
      </button>
    </div>
  `;
}

function renderBranchAffinityNudge(
  run: Run,
  decision: RunDecision,
  context: RunDecisionRenderContext,
) {
  const payload = decision.payload as BranchAffinityNudgePayload;
  const cand = payload.candidate;

  return html`
    <style>
      .ban-card {
        display: grid;
        grid-template-columns: 1fr auto;
        gap: 8px;
        padding: 12px;
        background: ${colors.bgSurface};
        border: 1px solid ${colors.bgCard};
        border-left: 3px solid ${colors.accent};
        border-radius: 3px;
        margin: 8px 0;
      }
      .ban-slot {
        font-weight: 600;
        font-size: 14px;
        color: ${colors.textPrimary};
      }
      .ban-meta {
        font-size: 11px;
        color: ${colors.textMuted};
        line-height: 1.6;
      }
      .ban-meta a {
        color: ${colors.accent};
      }
      .ban-chips {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        margin-top: 6px;
      }
      .ban-chip {
        font-size: 10px;
        padding: 1px 6px;
        border-radius: 3px;
        background: ${colors.bgCard};
        border: 1px solid ${colors.bgCard};
        color: ${colors.textMuted};
      }
      .ban-chip.danger {
        color: ${colors.statusFail};
        border-color: ${colors.statusFail}55;
      }
      .ban-chip.warn {
        color: ${colors.statusWarn};
        border-color: ${colors.statusWarn}55;
      }
      .ban-files {
        margin-top: 8px;
        padding: 6px 8px;
        background: ${colors.bgCard};
        border-radius: 3px;
        font-size: 10px;
        color: ${colors.textMuted};
        font-family: ${fonts.mono};
      }
      .ban-files-title {
        color: ${colors.statusFail};
        margin-bottom: 4px;
      }
      .ban-files li {
        list-style: none;
        padding-left: 0;
      }
      .ban-actions {
        display: flex;
        gap: 8px;
        margin-top: 12px;
        flex-wrap: wrap;
      }
    </style>
    <div class="ban-card">
      <div>
        <div class="ban-slot">${cand.slotId}</div>
        <div class="ban-meta">
          machine ${cand.machine} · branch <code>${cand.branch || '(none)'}</code>
          ${cand.runner ? html` · ${cand.runner}${cand.model ? `/${cand.model}` : ''}` : nothing}
          <br />
          ${cand.currentRunId
            ? html`prior run
                <a href="#run/${cand.currentRunId}">${cand.currentRunId.slice(0, 8)}</a>`
            : 'no prior run'}
          ${cand.currentFlowType ? html` · ${cand.currentFlowType}` : nothing}
          ${cand.dispatchedAt ? html` · dispatched ${cand.dispatchedAt}` : nothing}
        </div>
        <div class="ban-chips">
          <span
            class=${`ban-chip ${cand.ctxPct != null && cand.ctxPct >= 80 ? 'danger' : ''}`}
            title="Worker context-window utilization"
            >ctx ${cand.ctxPct != null ? `${cand.ctxPct}%` : '?'}</span
          >
          <span
            class=${`ban-chip ${cand.uncommittedCount > 0 ? 'danger' : ''}`}
            title="Uncommitted files in worker repo"
            >files ${cand.uncommittedCount}</span
          >
          ${cand.nudgeCount > 0
            ? html`<span class="ban-chip" title="Nudges sent so far">×${cand.nudgeCount}</span>`
            : nothing}
          <span class="ban-chip" title="How the slot's branch matched the PR"
            >${cand.prMatchKind === 'pr-number' ? 'PR# match' : 'branch slug only'}</span
          >
          ${payload.riskFlags.map(
            (f) =>
              html`<span class="ban-chip warn" title="Risk flag from gateway eligibility check"
                >${f}</span
              >`,
          )}
        </div>
      </div>
    </div>
    ${cand.uncommittedCount > 0 && cand.uncommittedFiles.length > 0
      ? html`
          <div class="ban-files">
            <div class="ban-files-title">
              ${cand.uncommittedCount} uncommitted file(s) — worker may stomp these:
            </div>
            <ul>
              ${cand.uncommittedFiles.map((f) => html`<li>${f}</li>`)}
            </ul>
          </div>
        `
      : nothing}
    ${context.branchNudgeShowPicker
      ? html`
          <div style="margin-top:12px; padding-top:12px; border-top:1px solid ${colors.bgCard}">
            <div style="font-size:12px; color:${colors.textMuted}; margin-bottom:8px">
              Pick a free slot to dispatch on instead:
            </div>
            ${renderBranchNudgeFreeSlots(run, decision, payload, context)}
          </div>
        `
      : html`
          <div class="ban-actions">
            ${decision.actions.map((a) => {
              const confirming = context.pendingConfirm === a.id;
              const onClick =
                a.id === 'pick'
                  ? () => {
                      context.setBranchNudgeShowPicker(true);
                      context.setSelectedSlot(null);
                    }
                  : () => context.confirmResolve(run.id, decision, a.id);
              return html`
                <button
                  class="gate-action-btn ${confirming ? 'gate-confirming' : ''}"
                  style="${confirming
                    ? ''
                    : a.style === 'primary'
                      ? `background:${colors.accent}; border-color:${colors.accent}; color:#fff`
                      : a.style === 'danger'
                        ? `border-color:${colors.statusFail}; color:${colors.statusFail}`
                        : `border-color:${colors.textMuted}; color:${colors.textMuted}`}"
                  ?disabled=${context.actionsBlocked}
                  @click=${onClick}
                >
                  ${confirming ? `Confirm ${a.label}?` : a.label}
                </button>
              `;
            })}
          </div>
        `}
  `;
}

function renderBranchNudgeFreeSlots(
  run: Run,
  decision: RunDecision,
  payload: BranchAffinityNudgePayload,
  context: RunDecisionRenderContext,
) {
  const candidates = payload.freeSlotCandidates;
  if (candidates.length === 0) {
    return html`
      <div style="font-size:11px; color:${colors.textMuted}">
        No free slots available.
        <button
          class="gate-action-btn"
          style="border-color:${colors.textMuted}; color:${colors.textMuted}; margin-left:8px"
          @click=${() => {
            context.setBranchNudgeShowPicker(false);
          }}
        >
          Back
        </button>
      </div>
    `;
  }
  return html`
    <style>
      .bnp-slot {
        display: grid;
        grid-template-columns: 1fr 80px 120px 100px;
        align-items: center;
        gap: 8px;
        padding: 6px 12px;
        border-bottom: 1px solid ${colors.bgCard};
        cursor: pointer;
        border-left: 3px solid transparent;
      }
      .bnp-slot:hover {
        background: ${colors.bgSurface};
      }
      .bnp-slot.selected {
        border-left-color: ${colors.accent};
        background: ${colors.accent}11;
      }
      .bnp-name {
        font-weight: 600;
        font-size: 12px;
      }
      .bnp-branch {
        font-size: 11px;
        color: ${colors.textMuted};
      }
      .bnp-branch.stale {
        color: ${colors.statusFail};
      }
      .bnp-score {
        font-weight: 700;
        font-size: 13px;
        text-align: right;
      }
      .bnp-actions {
        display: flex;
        gap: 8px;
        margin-top: 12px;
      }
    </style>
    ${candidates.map((c) => {
      const isStale = isDispatchScoreStale(c.score);
      const selected = context.selectedSlotId === c.slotId;
      return html`
        <div
          class="bnp-slot ${selected ? 'selected' : ''}"
          @click=${() => {
            context.setSelectedSlot(c.slotId);
          }}
        >
          <div>
            <div class="bnp-name">${c.slotId}</div>
            <div class="bnp-branch ${isStale ? 'stale' : ''}">${c.branch || DEFAULT_BRANCH}</div>
          </div>
          <div
            class="bnp-score"
            style="color:${isDispatchScoreStale(c.score) ? colors.statusFail : colors.statusOk}"
          >
            ${c.score}
          </div>
          <div style="font-size:10px;color:${colors.textMuted}">${c.lifecycle}</div>
          <div style="font-size:10px;color:${colors.textMuted}">${c.machine}</div>
        </div>
      `;
    })}
    <div class="bnp-actions">
      <button
        class="gate-action-btn"
        style="background:${colors.accent}; border-color:${colors.accent}; color:#fff"
        ?disabled=${!context.selectedSlotId || context.actionsBlocked}
        @click=${() => context.resolveBranchNudgePick(run.id, decision.id)}
      >
        ${context.selectedSlotId ? `Use ${context.selectedSlotId}` : 'Select a slot'}
      </button>
      <button
        class="gate-action-btn"
        style="border-color:${colors.textMuted}; color:${colors.textMuted}"
        @click=${() => {
          context.setBranchNudgeShowPicker(false);
          context.setSelectedSlot(null);
        }}
      >
        Back
      </button>
    </div>
  `;
}
