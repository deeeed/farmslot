import {
  isReviewMode,
  isReviewValidationDepth,
  parseAutoFailover,
  parseDomainName,
  parseNativeProfileReference,
  parsePrivacyTier,
  qaDispatchMode,
  type Run,
  type RunCreateParams,
} from '@farmslot/protocol';

import { assertNoAutomatedPRConflict } from '../../backlog/pr-admission.js';
import { isValidSafetyTier } from '../../fleet/state.js';
import { assertCurrentReviewConfiguration } from '../../quality/review-config.js';
import { reviewPRIdentity } from '../../review/pr-identity.js';
import {
  assertRunnerTransport,
  assertSupportedRunnerSpelling,
  normalizeRunner,
  resolveRequestedHarnessProfile,
} from '../../runners/registry.js';
import {
  inheritableParentOwner,
  resolveNativeWorkerOwner,
  resolveReviewWorkspaceOwner,
} from '../../security/native-worker-owner.js';
import { currentSessionOriginator } from '../../security/work-originator.js';
import { isLeakedGatewayTestFixture } from '../test-run-leak.js';
import { resolveWorkerTransport } from '../worker-transport.js';

import { isProductionRunsDir } from './paths.js';
import { getAllRuns } from './state.js';
import type { ReviewPredecessorAdmission, RunRecordBuildOptions } from './types.js';

/**
 * Boundary validation + principal audit stamp for a requested one-dispatch
 * pressure override. The wire shape carries only machine/generation/reason;
 * the authenticated session originator is the sole authority for the audit
 * principal ('system' only for trusted in-process callers).
 */
export function normalizePressureOverrideRequest(params: RunCreateParams): Run['pressureOverride'] {
  const override = params.pressureOverride;
  if (!override) return undefined;
  const machine = typeof override.machine === 'string' ? override.machine.trim() : '';
  const pressureGeneration =
    typeof override.pressureGeneration === 'string' ? override.pressureGeneration.trim() : '';
  const reason = typeof override.reason === 'string' ? override.reason.trim() : '';
  if (!machine || !pressureGeneration || !reason) {
    throw new Error(
      'pressureOverride requires machine, pressureGeneration, and a non-empty operator reason',
    );
  }
  const originator = currentSessionOriginator();
  return {
    machine,
    pressureGeneration,
    reason,
    principalId: originator.kind === 'principal' ? originator.principalId : 'system',
    requestedAt: new Date().toISOString(),
    scope: 'single-dispatch',
  };
}

/** Boundary validation for the preview identity of an admitted decision. */
export function normalizePressureAdmissionRefRequest(
  params: RunCreateParams,
): Run['pressureAdmissionRef'] {
  const ref = params.pressureAdmissionRef;
  if (!ref) return undefined;
  const machine = typeof ref.machine === 'string' ? ref.machine.trim() : '';
  const pressureGeneration =
    typeof ref.pressureGeneration === 'string' ? ref.pressureGeneration.trim() : '';
  if (!machine || !pressureGeneration) {
    throw new Error('pressureAdmissionRef requires machine and pressureGeneration');
  }
  return { machine, pressureGeneration };
}

export function normalizeTaskNote(params: RunCreateParams): string | undefined {
  if (params.taskNote === undefined) return undefined;
  if (typeof params.taskNote !== 'string') throw new Error('taskNote must be a string');
  const note = params.taskNote.trim();
  if (!note) return undefined;
  if (params.taskFile)
    throw new Error(
      'taskNote applies only when Farmslot generates TASK.md. Omit taskFile, or write the note into that file.',
    );
  return note;
}

/** Trim or drop taskNote on the request that will be frozen. Other fields stay. */
export function creationRequestForFreeze(
  params: RunCreateParams,
  override: RunCreateParams | undefined,
): RunCreateParams {
  // A pack default made this run lead-driven; planned again without its caller, it must stay so.
  const lead = params.interactive && {
    interactive: true,
    ...(params.parentSession ? { parentSession: params.parentSession } : {}),
  };
  const selected = { ...(override ?? params), ...lead };
  const taskNote = normalizeTaskNote(selected);
  if (!taskNote) {
    const { taskNote: _omitted, ...rest } = selected;
    return rest;
  }
  return { ...selected, taskNote };
}

function assertPriorQaBinding(params: RunCreateParams, options?: RunRecordBuildOptions) {
  if ('priorQa' in params) throw new Error('Prior QA references are gateway-owned');
  qaDispatchMode(params);
  if (
    (params.qaMode === 'warm' || params.priorQaRunId !== undefined || options?.priorQa) &&
    (!options?.priorQa ||
      params.flowType !== 'qa' ||
      params.qaMode !== 'warm' ||
      params.priorQaRunId !== options.priorQa.runId ||
      params.engineState?.evalExperiment?.blind?.proof)
  )
    throw new Error('Warm QA requires a resolved non-blind prior QA reference');
}

export function assertGatewayOwnedCreateFields(
  params: RunCreateParams,
  options?: RunRecordBuildOptions,
): void {
  if ('reviewPredecessor' in params)
    throw new Error('Review predecessor admission is gateway-owned');
  if ('sourceProvenance' in params) throw new Error('Source provenance is gateway-owned');
  if ('origin' in params) throw new Error('Run origin is gateway-owned');
  if (
    'nativeOwnerPrincipalId' in params ||
    'createdByPrincipalId' in params ||
    'createdByPrincipalGeneration' in params ||
    'requestedByPrincipalId' in params ||
    'requestedByPrincipalGeneration' in params
  )
    throw new Error('Run ownership cannot be supplied in run parameters');
  if ('reviewPublication' in params || 'directReviewPublication' in params)
    throw new Error('Publication authority cannot be supplied in run parameters');
  if (params.engineState?.publishGate?.humanPublicationAdoption)
    throw new Error('Human publication adoption receipts are gateway-owned');
  if (options?.directReviewPublication && params.flowType !== 'review-pr')
    throw new Error('Direct publication requires a direct static review');
  if ('qaAfterReview' in params)
    throw new Error('Automatic QA snapshots cannot be supplied in run parameters');
  if (options?.qaAfterReview && params.flowType !== 'review-pr')
    throw new Error('Automatic QA can only follow static review');
  if (
    'qa' in params ||
    'reviewQaContract' in params ||
    'reviewWorkspace' in params ||
    'reviewWorkspaceSubject' in params
  ) {
    throw new Error('Workspace bindings cannot be supplied in run parameters');
  }
  assertPriorQaBinding(params, options);
  if (params.flowType === 'qa' && options?.reviewQa?.flowType !== 'qa')
    throw new Error('QA creation requires a resolved farm profile');
  if (options?.reviewQa && options.reviewQa.flowType !== params.flowType)
    throw new Error('Resolved workflow does not match run flow');
}

export interface ResolvedTransportAndOwnership {
  params: RunCreateParams;
  requestedHarness: ReturnType<typeof resolveRequestedHarnessProfile>;
  transport: 'tmux' | 'native' | undefined;
  nativeOwnerPrincipalId: string | undefined;
  nativeProfile: ReturnType<typeof parseNativeProfileReference> | undefined;
  requester: { requestedByPrincipalId?: string; requestedByPrincipalGeneration?: number };
  createdByPrincipalId: string | undefined;
  createdByPrincipalGeneration: number | undefined;
}

function resolveOriginatorAudit(
  parent: Run | undefined,
  nativeOwnerPrincipalId: string | undefined,
  options?: RunRecordBuildOptions,
): Pick<
  ResolvedTransportAndOwnership,
  'requester' | 'createdByPrincipalId' | 'createdByPrincipalGeneration'
> {
  const originator = currentSessionOriginator();
  const delegatedReviewOwner = options?.delegatedReviewOwner;
  // A delegated review belongs to its generation-zero native owner; the
  // requesting session is kept for audit and grants nothing.
  const requester =
    delegatedReviewOwner && originator.kind === 'principal'
      ? {
          requestedByPrincipalId: originator.principalId,
          ...(originator.principalGeneration
            ? { requestedByPrincipalGeneration: originator.principalGeneration }
            : {}),
        }
      : {};
  const createdByPrincipalId = delegatedReviewOwner
    ? delegatedReviewOwner
    : originator.kind === 'principal'
      ? originator.principalId
      : (options?.createdByPrincipalId ?? parent?.createdByPrincipalId ?? nativeOwnerPrincipalId);
  const createdByPrincipalGeneration = delegatedReviewOwner
    ? undefined
    : originator.kind === 'principal'
      ? originator.principalGeneration
      : options?.createdByPrincipalId
        ? options.createdByPrincipalGeneration
        : parent && parent.createdByPrincipalId === createdByPrincipalId
          ? parent.createdByPrincipalGeneration
          : undefined;
  return { requester, createdByPrincipalId, createdByPrincipalGeneration };
}

export function resolveTransportAndOwnership(
  inputParams: RunCreateParams,
  parent: Run | undefined,
  options?: RunRecordBuildOptions,
): ResolvedTransportAndOwnership {
  let params = inputParams;
  const explicitTransport = params.transport ?? parent?.transport;
  if (
    explicitTransport !== undefined &&
    explicitTransport !== 'tmux' &&
    explicitTransport !== 'native'
  )
    throw new Error('Unknown worker transport');
  assertSupportedRunnerSpelling(params.runner);
  const requestedHarness = resolveRequestedHarnessProfile(params.runner, params.harnessProfile);
  const requestedRunner = params.runner ? normalizeRunner(params.runner) : requestedHarness?.runner;
  const requireOwner = () =>
    (params.reviewWorkspaceTarget ? resolveReviewWorkspaceOwner : resolveNativeWorkerOwner)(
      options?.delegatedReviewOwner ??
        options?.nativeOwnerPrincipalId ??
        inheritableParentOwner(parent),
    );
  const transport = resolveWorkerTransport({
    requested: params.transport,
    inherited: parent?.transport,
    runner: requestedRunner,
    hasParent: Boolean(params.parentRunId),
    transportDefault: options?.transportDefault,
    blind: params.engineState?.evalExperiment?.blind,
    nudgeReuse: params.nudgeReuse,
    requireOwner,
  });
  // Refuse before a slot is found or prepared.
  if (requestedRunner) assertRunnerTransport(requestedRunner, transport ?? 'tmux');
  const nativeOwnerPrincipalId =
    transport === 'native' || (transport === 'tmux' && params.reviewWorkspaceTarget)
      ? requireOwner()
      : undefined;
  const selectedProfile = params.nativeProfile;
  if (selectedProfile !== undefined && transport !== 'native')
    throw new Error('Native profile selection requires native worker transport');
  const nativeProfile =
    selectedProfile === undefined ? undefined : parseNativeProfileReference(selectedProfile);
  if (nativeProfile) {
    if (params.runner && normalizeRunner(params.runner) !== nativeProfile.runner)
      throw new Error('Selected native profile belongs to another worker runner');
    params = { ...params, runner: nativeProfile.runner };
  }
  const audit = resolveOriginatorAudit(parent, nativeOwnerPrincipalId, options);
  return {
    params,
    requestedHarness,
    transport,
    nativeOwnerPrincipalId,
    nativeProfile,
    ...audit,
  };
}

function isPredecessorParentEligible(
  parent: Run | undefined,
  predecessor: ReviewPredecessorAdmission,
): parent is Run {
  return Boolean(
    parent &&
    predecessor.runId === parent.id &&
    predecessor.generation === (parent.engineState?.generation ?? 0) &&
    parent.status === 'blocked' &&
    parent.flowType === 'review-pr' &&
    parent.reviewWorkspace?.executionStoppedAt &&
    parent.transport === 'tmux' &&
    parent.prWork?.kind === 'review',
  );
}

function matchesPredecessorRequest(
  params: RunCreateParams,
  parent: Run,
  predecessor: ReviewPredecessorAdmission,
): boolean {
  const reviewer = parent.agentContexts?.find(
    (candidate) =>
      candidate.id === 'review' && candidate.role === 'review' && candidate.status === 'complete',
  );
  if (!reviewer || reviewer.reviewId !== predecessor.reviewId) return false;
  return (
    params.flowType === 'review-pr' &&
    params.reviewMode === 'warm' &&
    params.project === parent.project &&
    params.transport === parent.transport &&
    params.reviewWorkspaceTarget?.machine === parent.reviewWorkspaceTarget?.machine &&
    params.reviewWorkspaceTarget?.machine === parent.reviewWorkspace?.machine &&
    params.runner === reviewer.runner &&
    params.model === reviewer.model &&
    (params.effort ?? null) === (reviewer.effort ?? null) &&
    params.reviewContext?.reviewLineages.length === 1 &&
    params.reviewContext.reviewLineages[0]?.reviewId === predecessor.reviewId
  );
}

export function assertValidReviewPredecessor(
  params: RunCreateParams,
  parent: Run | undefined,
  predecessor: ReviewPredecessorAdmission | undefined,
  ownership: Pick<
    ResolvedTransportAndOwnership,
    'nativeOwnerPrincipalId' | 'createdByPrincipalId' | 'createdByPrincipalGeneration'
  >,
): void {
  if (!predecessor) return;
  const target = reviewPRIdentity(params);
  const priorTarget = reviewPRIdentity(parent);
  const targetMatches =
    Boolean(target && priorTarget) &&
    target!.repository.toLowerCase() === priorTarget!.repository.toLowerCase() &&
    target!.prNumber === priorTarget!.prNumber;
  const ownerMatches =
    parent !== undefined &&
    ownership.nativeOwnerPrincipalId === parent.nativeOwnerPrincipalId &&
    ownership.createdByPrincipalId === parent.createdByPrincipalId &&
    (ownership.createdByPrincipalGeneration ?? 0) === (parent.createdByPrincipalGeneration ?? 0);
  if (
    !isPredecessorParentEligible(parent, predecessor) ||
    !matchesPredecessorRequest(params, parent, predecessor) ||
    !targetMatches ||
    !ownerMatches
  ) {
    throw new Error('Review predecessor changed or is not eligible for an owned warm handoff');
  }
}

export function assertCreateAdmissionBoundaries(
  params: RunCreateParams,
  options: RunRecordBuildOptions | undefined,
  predecessor: ReviewPredecessorAdmission | undefined,
): void {
  assertNoAutomatedPRConflict(
    params,
    getAllRuns().filter((run) => run.id !== options?.runId && run.id !== predecessor?.runId),
  );
  if (Array.isArray(params.allowedSlots) && params.allowedSlots.length === 0) {
    throw new Error('Cannot create run: active slot filters resolved to no matching slots');
  }
  if (
    params.requiredCapabilities !== undefined &&
    (!Array.isArray(params.requiredCapabilities) ||
      params.requiredCapabilities.some((id) => typeof id !== 'string' || !id.trim()))
  )
    throw new Error('requiredCapabilities must be an array of non-empty capability ids');
  if (isProductionRunsDir() && isLeakedGatewayTestFixture(params)) {
    throw new Error(
      'Refusing to create gateway test fixture run in production .runs/ — run tests via run-tsx-tests.mjs or set NODE_TEST_CONTEXT=1',
    );
  }
  assertCurrentReviewConfiguration(params, 'run');
  if (
    params.reviewAutoFinish !== undefined &&
    (params.flowType !== 'review-pr' || typeof params.reviewAutoFinish !== 'boolean')
  )
    throw new Error('reviewAutoFinish requires a static review boolean');
  if (params.reviewMode !== undefined && !isReviewMode(params.reviewMode)) {
    throw new Error(`Invalid reviewMode: ${String(params.reviewMode)}`);
  }
  if (
    params.reviewValidationDepth !== undefined &&
    !isReviewValidationDepth(params.reviewValidationDepth)
  ) {
    throw new Error(`Invalid reviewValidationDepth: ${String(params.reviewValidationDepth)}`);
  }
}

export function validateCreateFieldBoundaries(params: RunCreateParams): {
  domain: string | undefined;
  taskNote: string | undefined;
  privacyTier: Run['privacyTier'];
  autoFailover: Run['autoFailover'];
  pressureOverride: Run['pressureOverride'];
  pressureAdmissionRef: Run['pressureAdmissionRef'];
} {
  // Reject invalid safetyTier values at the boundary — params come from
  // WebSocket JSON where the type system can't enforce SafetyTier. An
  // unrecognized string would silently flow through to flag resolution and
  // fall back to the runner default without logging the user's mistake.
  if (params.safetyTier !== undefined && !isValidSafetyTier(params.safetyTier)) {
    throw new Error(`Invalid safetyTier: ${String(params.safetyTier)}`);
  }
  // Same boundary posture as safetyTier: params arrive over WebSocket JSON, so
  // reject malformed domain names here instead of letting them reach fixture
  // paths and sed replacement text in sync-fixtures.sh (which validates too).
  // The contract matches worker-template variant names and the pool domain field.
  const domain = parseDomainName(params.domain);
  const taskNote = normalizeTaskNote(params);
  if (params.pressureOverride && params.pressureAdmissionRef) {
    throw new Error('run.create accepts either pressureOverride or pressureAdmissionRef, not both');
  }
  return {
    domain,
    taskNote,
    privacyTier: parsePrivacyTier(params.privacyTier),
    autoFailover: parseAutoFailover(params.autoFailover),
    pressureOverride: normalizePressureOverrideRequest(params),
    pressureAdmissionRef: normalizePressureAdmissionRefRequest(params),
  };
}
