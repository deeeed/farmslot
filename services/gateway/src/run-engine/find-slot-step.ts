import { setTimeout as delay } from 'node:timers/promises';

import {
  type AppBindingMismatchPayload,
  type DecisionAction,
  DEFAULT_BRANCH,
  type DispatchPreviewParams,
  type DispatchPreviewResult,
  Events,
  type FleetStatus,
  isDispatchScoreStale,
  isTerminalRunStatus,
  type PoolConfig,
  ReviewQaConfigurationError,
  type Run,
  type RunDecision,
  type RunDecisionPayload,
  SLOT_DESTRUCTIVE_OPS,
  SLOT_LIFECYCLE,
  SLOT_STALE_BRANCH_SCORE_PENALTY,
  type SlotStatus,
} from '@farmslot/protocol';
import { canonicalResourceJson } from '@farmslot/protocol/client-cache';
import { withProjectSources } from '@farmslot/slot-config';

import { loadSlotVars } from '../core/config.js';
import { sleepUntilDrainEnds } from '../core/gateway-drain.js';
import {
  claimSlotStatusIf,
  getProjectField,
  loadProjectVars,
  nextSlotEpoch,
  readSlotRow,
  resetSlotIf,
  SLOT_PHASE_RELEASING,
  slotOwnershipReleaseFields,
  snapshotSlotFields,
  transitionSlotStatus,
  updateSlotStatus,
} from '../core/index.js';
import { activePrepareSlots } from '../core/native-worker-exclusion.js';
import {
  activeRunIds,
  activeRunSlotIds,
  affinitySlotReusable,
  assertAllowedSlotSelection,
  automaticSlotLoadBlocker,
  automaticSlotLoads,
  automaticSlotLoadWait,
  AutomaticSlotLoadWaitError,
  capturePressureAdmissionDecisionsLightweight,
  companionResourceBlocker,
  consumedPressureAdmissionRef,
  findAffinitySlot,
  findBestSlot,
  inspectReleasableBranchHolders,
  isCdpLive,
  isFreeSlot,
  isPinnedSlotSelection,
  isReplaceableWarmSlot,
  isSlotClaimRefusedError,
  parkPreservedSlotIds,
  pickedSlotIneligibility,
  prepareProfileNeedsCompanionResource,
  PressureAdmissionRejectedError,
  projectConfigsFromProjects,
  releaseBranchHolderForSelection,
  resolveDispatchTargetBranch,
  resolveExecutePressureOutcome,
  selectBranchAffinityRefreshSlots,
  SLOT_CLAIM_REFUSED_CODE,
  slotClaimBlockedByRelease,
  slotClaimBlocker,
  type SlotLoadWait,
  slotModelNodeBlocker,
  slotRepoBlocker,
  slotScore,
  type SlotScoringProjectConfig,
  type SlotSelectionOptions,
  slotSelectionOptionsFor,
  validateSlotForDispatch,
  withMachineRunCaps,
} from '../dispatch/index.js';
import { machineDispatchPolicies } from '../fleet/machine-pool.js';
import { recoveryFromRow } from '../fleet/slot-recovery.js';
import {
  loadFleetStatus,
  loadPoolConfigs,
  loadProjectConfig,
  loadProjectConfigs,
  mapLifecycleAndPhase,
  statusRowLifecycle,
} from '../fleet/state.js';
import {
  assertSkillsOverrideDisjointFromSlotRepo,
  assertSkillsOverrideSlotHostCompatible,
  localSkillsOverrideAllowedSlots,
  verifyResolvedSkillsSourceOverride,
} from '../host-services/skills-source-override.js';
import {
  assertSlotNotOperatorRoot,
  reprobeSlotRepoBlocker,
  resetSlotRepoToIdle,
  slotIdleResetStepDetail,
} from '../prepare/slot-tracking.js';
import { type GatewayResourceRevisions, resourceRevisions } from '../resources/revisions.js';
import {
  isCancelledSlotHolder,
  reclaimCancelledSlot,
} from '../run-lifecycle/cancelled-slot-reclaim.js';
import { cleanupHoldClearsSoon, type CleanupHoldLookup } from '../run-lifecycle/cleanup-hold.js';
import { reclaimFinishedSlot } from '../run-lifecycle/finished-slot-reclaim.js';
import { assertNativeSlotReplacementOwner } from '../runners/native/worker.js';
import {
  assertNativeProfileSlot,
  inspectNativeWorkerProfile,
  nativeProfileAllowedSlots,
} from '../runners/native/worker-profile.js';
import {
  resolveHarnessProfile,
  runnerDefaultSafetyTier,
  runnerModelNodeBlocker,
  runnerModelNodePreference,
  runnerRequiresAccountResolvedModel,
} from '../runners/registry.js';
import { resolveStrictAccountDispatchModel } from '../runners/visible-models.js';
import { requestedRunSlotId } from '../runs/slot-pin.js';
import {
  getAllRuns,
  getAllRunsWithArchived,
  getRun,
  getRunWithArchived,
  persistRunNow,
  updateRun,
  updateRunStep,
} from '../runs/store.js';
import {
  admitRunSources,
  planRunSourceSlots,
  refreshRunSourcePlan,
  retainedSourceOwner,
  SourceAdmissionRefusal,
  withRunSources,
} from '../sources/runtime.js';
import {
  projectUsesExecutionTemplateCatalog,
  resolveConfiguredExecutionTemplateForRunSlot,
} from '../tasks/execution-template-catalog.js';
import { precheckTaskDirCollision } from '../tasks/writer.js';

import { appBindingMismatch, boundApp, type ProjectAppDefaults } from './app-binding.js';
import { canReplayBranchAffinityDecision, findLatestResolvedDecision } from './decision-replay.js';
import { assertNativeRunForSlot, runExplicitRunnerModel } from './dispatch-policy.js';
import { whileDrainAdmits } from './drain-admission.js';
import { hasEngineDecisionWaiter, resolveEngineDecision } from './engine-decisions.js';
import { BlockedRunError } from './errors.js';
import {
  collectBranchAffinityNudgeCandidates,
  dispatchPreview,
  prepareSlotForFreshReuse,
  refreshBranches,
  verifyBranchAffinityNudgeStillEligible,
} from './method-ports.js';
import { continuedOperatorPick, operatorPickedSlot } from './operator-slot-pick.js';
import { canReconcileReviewQaRun, reviewQaMigrationPatch } from './review-qa-migration.js';
import { runSupersededSince } from './run-generation.js';
import { slotCapabilityBlocker, slotCapabilityCatalogs } from './slot-capability-requirements.js';
import { describeSlotClaimBlocker, type SlotHistoryRun } from './slot-claim-blocker.js';

interface StepIO {
  inputs?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
}

interface FindSlotAttempt extends StepIO {
  slotAvailabilityChanged?: boolean;
  hostLoadWait?: SlotLoadWait;
}

type BroadcastFn = (event: string, payload: unknown) => void;

interface RunEngineFlags {
  skipPrepare?: true;
  nudgeReuse?: true;
  freshReuse?: true;
  warmSessionReuse?: true;
}

/**
 * Await a wait that blocks the step and record it as the step's queue time,
 * open (`queuedSince`) while it lasts. Timed around the await, so a decision an
 * earlier attempt already resolved replays at once and adds nothing. A waiter
 * that outlives a re-entry adds nothing either: that attempt times its own waits.
 */
export async function awaitAsQueueTime<T>(
  runId: string,
  stepName: string,
  wait: () => Promise<T>,
  now: () => number = Date.now,
): Promise<T> {
  const findStep = () => getRun(runId)?.steps.find((candidate) => candidate.name === stepName);
  const startedAt = findStep()?.startedAt;
  const sinceMs = now();
  const queuedSince = new Date(sinceMs).toISOString();
  if (findStep()) updateRunStep(runId, stepName, { queuedSince });
  try {
    return await wait();
  } finally {
    const step = findStep();
    if (step && step.startedAt === startedAt && step.queuedSince === queuedSince) {
      updateRunStep(runId, stepName, {
        queuedMs: (step.queuedMs ?? 0) + Math.max(0, now() - sinceMs),
        queuedSince: undefined,
      });
    }
  }
}

export interface FindSlotStepContext {
  broadcastFn: BroadcastFn;
  buildDispatchPreviewParamsForRun: (run: Run) => DispatchPreviewParams;
  createEngineDecision: (
    runId: string,
    reason: string,
    description: string,
    actions: DecisionAction[],
    payload?: RunDecisionPayload,
    options?: {
      canReplay?: (existing: RunDecision) => boolean;
      onWaiting?: (decisionId: string) => void;
      generation?: number;
    },
  ) => Promise<string>;
  determineSelectionMethodForRun: (
    run: Pick<Run, 'flowType'>,
    requestedSlotId: string | undefined,
    projectSlots: Array<Pick<Run, never> & { lifecycle: string; slot: string }>,
    slotId: string,
  ) => 'user-specified' | 'affinity' | 'scored';
  handleCollisionDecision: (
    runId: string,
    current: Run,
    existingDirs: string[],
    ticketSlug: string,
  ) => Promise<'create-new'>;
  requiresCollisionPrecheck: (flowType: Run['flowType']) => boolean;
  resolveRunDispatchRunnerModel: (
    run: Pick<Run, 'metrics'>,
    preview: { runner: string; model: string },
  ) => { runner: string; model: string };
  setRunFlags: (runId: string, flags: RunEngineFlags) => void;
}

/** Active-worker takeover is reserved for PR-bound follow-ups; other flows may replace only unowned warm slots. */
export function activeWorkerFreshReuseAllowed(flowType: Run['flowType']): boolean {
  return flowType === 'review-pr' || flowType === 'pr-complete' || flowType === 'update-branch';
}

/**
 * Enabled slots of the project bound to `app`, from one pool read and the fleet's
 * enablement. Undefined, and logged, when they could not be listed.
 */
async function slotsBoundToApp(
  project: string,
  app: string,
  defaults: ProjectAppDefaults,
): Promise<string[] | undefined> {
  try {
    // Strict: an unreadable status file, or a pool file the last refresh could not
    // read, means the list would be incomplete, not empty.
    const [pools, fleet] = await Promise.all([loadPoolConfigs(), loadFleetStatus(false, true)]);
    if (fleet.poolErrors?.length)
      throw new Error(
        `unreadable pool files: ${fleet.poolErrors.map((entry) => entry.file).join(', ')}`,
      );
    const enabled = new Set(
      fleet.slots.filter((slot) => slot.enabled && !slot.missingFromPool).map((slot) => slot.slot),
    );
    return pools
      .flatMap((pool) => pool.slots)
      .filter(
        (slot) =>
          slot.project === project &&
          enabled.has(slot.id) &&
          boundApp(slot.app, defaults)?.app === app,
      )
      .map((slot) => slot.id);
  } catch (error) {
    console.warn(
      `[run-engine] could not list ${project} slots bound to ${app}: ${(error as Error).message}`,
    );
    return undefined;
  }
}

type AppBindingKey = Pick<AppBindingMismatchPayload, 'slotId' | 'runApp' | 'slotApp'>;

function sameAppBinding(prior: RunDecisionPayload | undefined, current: AppBindingKey): boolean {
  return (
    prior?.kind === 'app_binding_mismatch' &&
    prior.slotId === current.slotId &&
    prior.runApp === current.runApp &&
    prior.slotApp === current.slotApp
  );
}

function appBindingAborted({ slotId, runApp, slotApp }: AppBindingKey): Error {
  return new Error(
    `App binding mismatch: ${slotId} is bound to ${slotApp}, not ${runApp}; aborted before the claim`,
  );
}

/**
 * A fresh Continue: what selection saw (eligibility, pressure, the slot's owner)
 * may have changed while the card was open, so the attempt starts over and
 * replays the answer.
 */
class AppBindingContinued extends Error {
  constructor(
    readonly slotId: string,
    readonly operatorPick: boolean,
  ) {
    super(`Continued on ${slotId}'s app binding; selecting again`);
  }
}

/**
 * The slot's task binding, Metro and launch actions follow its app, never
 * `run.app` (F306). Asked when a slot is chosen, before anything on it changes:
 * Abort fails the run, Continue restarts selection. A stored answer for the same
 * slot and apps replays, an abort included.
 */
async function confirmAppBinding(
  run: Run,
  slotId: string,
  decide: FindSlotStepContext['createEngineDecision'],
  operatorPick = false,
): Promise<void> {
  if (!run.app?.trim()) return;
  const [slot, project] = await Promise.all([loadSlotVars(slotId), loadProjectVars(run.project)]);
  const mismatch = appBindingMismatch(run.app, slot.resourceVars.app, project.projectJson);
  if (!mismatch) return;
  const { runApp, slotApp, source } = mismatch;
  const key = { slotId, runApp, slotApp };
  const answered = findLatestResolvedDecision(
    (getRun(run.id) ?? run).decisions,
    'app_binding_mismatch',
    (decision) => sameAppBinding(decision.payload, key),
  )?.resolvedAction;
  if (answered === 'continue') return;
  if (answered) throw appBindingAborted(key);
  const boundSlots = await slotsBoundToApp(run.project, runApp, project.projectJson);
  const payload: AppBindingMismatchPayload = {
    kind: 'app_binding_mismatch',
    ...key,
    source,
    ...(boundSlots ? { boundSlots } : {}),
    ...(operatorPick ? { operatorPick: true as const } : {}),
  };
  const bound = !boundSlots
    ? `The slots bound to ${runApp} could not be listed.`
    : boundSlots.length
      ? `Slots bound to ${runApp}: ${boundSlots.join(', ')}.`
      : `No ${run.project} slot is bound to ${runApp}.`;
  const action = await decide(
    run.id,
    'app_binding_mismatch',
    `Run app ${runApp} differs from ${slotId}'s binding ${slotApp} (${source === 'slot' ? 'pool slot app' : 'project default'}). The task binding, Metro and launch actions on that slot follow ${slotApp}, not the run. ${bound}`,
    [
      {
        id: 'abort',
        label: 'Abort run',
        style: 'danger',
        description: `Stop before claiming ${slotId}. Nothing on the slot changes.`,
      },
      {
        id: 'continue',
        label: `Continue on ${slotApp}`,
        style: 'secondary',
        description: `Select again and claim ${slotId}. Its task and runtime stay bound to ${slotApp}.`,
      },
    ],
    payload,
    { canReplay: (prior) => sameAppBinding(prior.payload, key) },
  );
  if (action !== 'continue') throw appBindingAborted(key);
  throw new AppBindingContinued(slotId, operatorPick);
}

/** The binding the operator continued on for the slot the run claimed, if any. */
function acceptedAppBinding(run: Run | undefined): AppBindingMismatchPayload | undefined {
  if (!run?.slotId) return undefined;
  const decision = findLatestResolvedDecision(
    run.decisions,
    'app_binding_mismatch',
    (candidate) =>
      candidate.payload?.kind === 'app_binding_mismatch' && candidate.payload.slotId === run.slotId,
  );
  return decision?.resolvedAction === 'continue' &&
    decision.payload?.kind === 'app_binding_mismatch'
    ? decision.payload
    : undefined;
}

/**
 * Selection-time slot claim. All claim-type writes must refuse a slot whose
 * phase is 'releasing' (an in-flight teardown owns it and will kill/reset
 * whatever lands there) and bump the ownership epoch so any teardown racing
 * this claim aborts its remaining writes instead of clobbering the claim.
 */

/**
 * A slot this run will prepare next must not be under another prepare guard: prepare would
 * refuse it 'already preparing' (1b542e2f). Card picks and reuse claims reach the claim
 * without the explicit-pick wait, and a guard can be taken after selection, so the claim
 * waits for it the same way, as queue time.
 */
export async function waitForPrepareGuard(
  runId: string,
  generation: number,
  slotId: string,
  deps: {
    preparing?: (slotId: string) => boolean;
    runLookup?: (id: string) => Pick<Run, 'status' | 'engineState'> | undefined;
    now?: () => number;
    sleep?: (ms: number) => Promise<unknown>;
    timeoutMs?: number;
    wrapWait?: (wait: () => Promise<void>) => Promise<void>;
  } = {},
): Promise<void> {
  const {
    preparing = (id) => activePrepareSlots.has(id),
    runLookup = getRun,
    now = Date.now,
    sleep = delay,
    timeoutMs = EXPLICIT_SLOT_RELEASE_WAIT_MS,
    wrapWait = (wait) => awaitAsQueueTime(runId, 'find-slot', wait),
  } = deps;
  if (!preparing(slotId)) return;
  await wrapWait(async () => {
    const deadline = now() + timeoutMs;
    while (preparing(slotId)) {
      if (runSupersededSince(runLookup(runId), generation)) throw runChangedError(runId, slotId);
      // A conflict: find-slot selects again (skipping the slot) instead of failing the run.
      if (now() >= deadline)
        throw slotClaimRefusedError(
          slotId,
          `Slot ${slotId} is still preparing after ${Math.round(timeoutMs / 60_000)}m`,
          true,
        );
      await sleep(EXPLICIT_SLOT_RELEASE_POLL_MS);
    }
  });
}

async function claimSelectedSlot(
  slotId: string,
  runId: string,
  generation: number,
  context: Pick<FindSlotStepContext, 'broadcastFn' | 'createEngineDecision'>,
  phase: 'preparing' | 'working',
  agent?: 'working',
  opts?: { takeoverLiveOwner?: boolean; reserveOnly?: boolean },
): Promise<void> {
  const run = getRun(runId);
  if (!run) throw new Error(`Run not found while claiming slot: ${runId}`);
  if (run.transport === 'native') {
    const slotRunner = (await readSlotRow(slotId))?.runner;
    assertNativeRunForSlot(run, typeof slotRunner === 'string' ? slotRunner : undefined);
  }
  if (phase === 'preparing') await waitForPrepareGuard(runId, generation, slotId);
  // The gate for every claim, before source admission and the claim itself. Paths
  // that may change a slot before claiming it (safe reuse, takeovers, picks) asked
  // already and replay here; a clean scored pick, affinity, the skip-prepare preview
  // and workspace review are first asked here.
  await confirmAppBinding(run, slotId, context.createEngineDecision);
  if (runSupersededSince(getRun(runId), generation)) throw runChangedError(runId, slotId);
  const pools = await loadPoolConfigs();
  const pool = pools.find((pool) => pool.slots.some((slot) => slot.id === slotId));
  const machineCap = machineRunCapForClaim(run, pools, slotId);
  if (run.sourcePlan && !pool)
    throw new SourceAdmissionRefusal('Selected slot has no configured source execution node');
  if (run.sourcePlan) {
    let retainedRunId: string | undefined;
    if (opts?.takeoverLiveOwner && !opts.reserveOnly) {
      const row = await readSlotRow(slotId);
      retainedRunId = retainedSourceOwner(run, row?.current_run_id);
    }
    await admitRunSources(runId, {
      nodeId: pool!.machine,
      slotId,
      retainedRunId,
      ...(opts?.takeoverLiveOwner || opts?.reserveOnly ? { requestedSlotId: slotId } : {}),
    });
  }
  return withRunSources(
    getRun(runId)!,
    async () => {
      const current = getRun(runId);
      if (runSupersededSince(current, generation)) throw runChangedError(runId, slotId);
      const requiredCapabilities = current!.engineState?.slotCapabilityRequirements?.capabilityIds;
      const catalogs = await slotCapabilityCatalogs([slotId], requiredCapabilities);
      const capabilityRefusal = slotCapabilityBlocker(slotId, requiredCapabilities, catalogs);
      if (capabilityRefusal) throw new Error(`Slot ${slotId}: ${capabilityRefusal}`);
      if (runSupersededSince(getRun(runId), generation)) throw runChangedError(runId, slotId);
      // A guard taken while this claim waited on admission (sources, catalogs) would refuse
      // the run's prepare: refuse as a conflict, so find-slot selects again.
      if (phase === 'preparing' && activePrepareSlots.has(slotId))
        throw slotClaimRefusedError(slotId, `Slot ${slotId} is preparing`, true);
      // Record the binding only after source revalidation. Automatic replans keep their
      // original open request, while the claim and any teardown see this exact target.
      if (current?.slotId !== slotId) updateRun(runId, { slotId });
      return claimAdmittedSlot(slotId, runId, generation, context.broadcastFn, phase, agent, {
        ...opts,
        machineCap,
      });
    },
    { nodeId: pool?.machine },
  );
}

async function claimAdmittedSlot(
  slotId: string,
  runId: string,
  generation: number,
  emit: BroadcastFn,
  phase: 'preparing' | 'working',
  agent?: 'working',
  opts?: SlotClaimOptions,
): Promise<void> {
  const run = getRun(runId);
  if (!run) throw new Error(`Run not found while claiming slot: ${runId}`);
  let slotVars: Awaited<ReturnType<typeof loadSlotVars>> | undefined;
  if (run.nativeProfile || run.skillsSourceOverride) {
    slotVars = await loadSlotVars(slotId);
  }
  if (run.nativeProfile) assertNativeProfileSlot(run.nativeProfile, slotVars!);
  if (run.skillsSourceOverride) {
    assertSkillsOverrideSlotHostCompatible(slotVars!, run.skillsSourceOverride);
    await assertSkillsOverrideDisjointFromSlotRepo(slotVars!.remoteRepo, run.skillsSourceOverride);
    await verifyResolvedSkillsSourceOverride(run.skillsSourceOverride);
  }
  if (opts?.takeoverLiveOwner || opts?.reserveOnly) assertNativeSlotReplacementOwner(slotId, runId);
  let selectedExecutionTemplate:
    | import('@farmslot/protocol').ExecutionTemplateReference
    | undefined;
  const projectConfig = await loadProjectConfig(run.project);
  if (projectConfig?.executionTemplates) {
    const [projectVars, resolvedSlotVars] = await Promise.all([
      loadProjectVars(run.project),
      slotVars ? Promise.resolve(slotVars) : loadSlotVars(slotId),
    ]);
    if (!projectUsesExecutionTemplateCatalog(projectVars)) {
      throw new Error(
        `Project "${run.project}" exposes execution-template capability but raw project configuration is missing execution_templates.`,
      );
    }
    const selected = await resolveConfiguredExecutionTemplateForRunSlot(
      projectVars,
      resolvedSlotVars,
      {
        flowType: run.flowType,
        mode: run.mode,
        domain: run.domain,
        executionTemplateId: run.executionTemplateId,
        candidateTemplate: run.engineState?.evalExperiment?.candidateTemplate,
        skillsSourceOverride: run.skillsSourceOverride,
      },
    );
    selectedExecutionTemplate = selected.reference;
    if (
      run.executionTemplate &&
      (run.executionTemplate.id !== selected.reference.id ||
        run.executionTemplate.sourceId !== selected.reference.sourceId ||
        run.executionTemplate.sha256 !== selected.reference.sha256 ||
        run.executionTemplate.skillsSourceOverride?.digest !==
          selected.reference.skillsSourceOverride?.digest)
    ) {
      throw new Error(
        `Execution template changed before slot claim: expected ${run.executionTemplate.id} from ${run.executionTemplate.sourceId} at ${run.executionTemplate.sha256}, got ${selected.reference.id} from ${selected.reference.sourceId} at ${selected.reference.sha256}. Dispatch the run again.`,
      );
    }
  }

  if (!run.engineState?.flags?.skipPrepare) {
    if (!run.engineState?.flags?.freshReuse && !opts?.takeoverLiveOwner && !opts?.reserveOnly)
      await reclaimFinishedSlotForClaim(slotId, run, emit);
    await releaseBranchHolderForSelection(slotId, run.branch);
  }
  await commitSlotClaim(slotId, runId, generation, phase, agent, opts);
  if (selectedExecutionTemplate && !run.executionTemplate) {
    updateRun(runId, { executionTemplate: selectedExecutionTemplate });
  }
}

/** Someone else acting on the slot (a recovery, a rival claim) ends by itself, whatever refusal it
 * caused: select again or wait. A held recovery journal refuses the slot, not the run, so a caller
 * with other slots (affinity) selects again. */
async function reclaimFinishedSlotForClaim(slotId: string, run: Run, emit: BroadcastFn) {
  const before = await readSlotRow(slotId);
  try {
    await reclaimFinishedSlot(slotId, run, emit);
  } catch (error) {
    const after = await readSlotRow(slotId);
    if (slotChangedUnderAttempt(slotId, before, after))
      throw slotClaimRefusedError(slotId, 'the slot changed during reclaim', true);
    if (after && recoveryFromRow(after))
      throw slotClaimRefusedError(slotId, error instanceof Error ? error.message : String(error));
    throw error;
  }
}

/** A workspace recovery (an automatic idle return, a refresh) is running on the slot now. It
 * holds the prepare guard and its fenced row while it runs; a failed one is held for an operator
 * instead. After a gateway crash the fenced row stays until the reconciler resumes the recovery,
 * which needs the slot's node back, so a wait on it ends once that node returns. */
function workspaceRecoveryInFlight(
  slotId: string,
  row: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  return (
    activePrepareSlots.has(slotId) ||
    (!!row?.workspace_recovery &&
      row.lifecycle === 'busy' &&
      row.phase === SLOT_PHASE_RELEASING &&
      !row.current_run_id)
  );
}

/** Another actor changed the slot while this run tried it: a recovery is running, a claim moved
 * its ownership epoch (every claim does), or another recovery finished meanwhile: the slot is
 * ready again with a different marker, head or branch (recovery keeps the epoch). This run's own
 * recovery that failed leaves the slot held instead, which is its real refusal, not a change. */
function slotChangedUnderAttempt(
  slotId: string,
  before: Readonly<Record<string, unknown>> | null | undefined,
  after: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  const recoveryId = (row: typeof before) => (row ? recoveryFromRow(row)?.id : undefined);
  return (
    workspaceRecoveryInFlight(slotId, after) ||
    (Number(before?.slot_epoch) || 0) !== (Number(after?.slot_epoch) || 0) ||
    (after?.lifecycle === 'ready' &&
      (recoveryId(before) !== recoveryId(after) ||
        (before?.head_sha ?? null) !== (after?.head_sha ?? null) ||
        (before?.branch ?? null) !== (after?.branch ?? null)))
  );
}

/**
 * The claim write itself, with its refusal named and a superseded attempt's
 * claim undone. Exported with its state writers injectable so the cancel
 * window can be driven with the write still pending.
 */
/** A machine's automatic-dispatch cap, rechecked when a claim commits. */
export interface MachineRunCap {
  machine: string;
  maxConcurrentRuns: number;
  /** The machine's slots by pool membership: a claim-created row may carry no `machine`. */
  slotIds: readonly string[];
}

/** The cap a claim of `slotId` must respect; an operator pin bypasses it, as at selection. */
export function machineRunCapForClaim(
  run: Pick<Run, 'requestedSlotId' | 'allowedSlots'>,
  pools: readonly PoolConfig[],
  slotId: string,
): MachineRunCap | undefined {
  const machine = pools.find((pool) => pool.slots.some((slot) => slot.id === slotId))?.machine;
  if (!machine) return undefined;
  if (
    isPinnedSlotSelection({ slotId: run.requestedSlotId ?? null, allowedSlots: run.allowedSlots })
  )
    return undefined;
  const maxConcurrentRuns = machineDispatchPolicies(pools).get(machine)?.maxConcurrentRuns;
  if (maxConcurrentRuns === undefined) return undefined;
  const slotIds = pools
    .filter((pool) => pool.machine === machine)
    .flatMap((pool) => pool.slots.map((slot) => slot.id));
  return { machine, maxConcurrentRuns, slotIds };
}

/**
 * Why claiming `slotId` would exceed its machine's cap, counted over the rows of the same
 * serialized claim write with the fleet's own lifecycle reading (legacy rows included), so
 * concurrent claims on different slots cannot both pass.
 */
export function machineRunCapRefusal(
  cap: MachineRunCap,
  slotId: string,
  rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
): string | null {
  const members = new Set(cap.slotIds);
  const busy = rows.filter(
    (row) =>
      row.slot !== slotId &&
      members.has(String(row.slot)) &&
      statusRowLifecycle(row).lifecycle === SLOT_LIFECYCLE.busy,
  ).length;
  return busy >= cap.maxConcurrentRuns
    ? `Machine ${cap.machine} runs ${busy} of max_concurrent_runs ${cap.maxConcurrentRuns}`
    : null;
}

export interface SlotClaimOptions {
  takeoverLiveOwner?: boolean;
  reserveOnly?: boolean;
  /** Rechecked in the claim write; a reservation adds no busy slot and skips it. */
  machineCap?: MachineRunCap;
}

export async function commitSlotClaim(
  slotId: string,
  runId: string,
  generation: number,
  phase: 'preparing' | 'working',
  agent: 'working' | undefined,
  opts: SlotClaimOptions | undefined,
  deps: {
    claimSlotStatusIf?: typeof claimSlotStatusIf;
    resetSlotIf?: typeof resetSlotIf;
    transitionSlotStatus?: typeof transitionSlotStatus;
    readRow?: typeof readSlotRow;
    runLookup?: (id: string) => Pick<Run, 'status' | 'engineState'> | undefined;
    listSlotRuns?: () => Promise<SlotHistoryRun[]>;
    cleanupHoldRun?: CleanupHoldLookup;
  } = {},
): Promise<void> {
  const {
    claimSlotStatusIf: claimIf = claimSlotStatusIf,
    resetSlotIf: resetIf = resetSlotIf,
    transitionSlotStatus: transition = transitionSlotStatus,
    readRow = readSlotRow,
    runLookup = getRun,
    listSlotRuns = getAllRunsWithArchived,
    cleanupHoldRun = getRunWithArchived,
  } = deps;
  const reservation = Boolean(opts?.takeoverLiveOwner || opts?.reserveOnly);
  const releaseRecoveryClaim = async (
    observed: Readonly<Record<string, unknown>>,
    claimEpoch?: number,
  ) => {
    const epoch = claimEpoch ?? (Number(observed.slot_epoch) || 0);
    const recovery = JSON.stringify(observed.workspace_recovery);
    return transition(slotId, (slot) => {
      const claimant = runLookup(runId);
      if (
        reservation ||
        !observed.workspace_recovery ||
        (claimEpoch === undefined &&
          (claimant?.status !== 'slot-finding' || runSupersededSince(claimant, generation))) ||
        (Number(slot.slot_epoch) || 0) !== epoch ||
        slot.current_run_id !== runId ||
        slot.phase === SLOT_PHASE_RELEASING ||
        slot.cleanup_run_id ||
        slot.handoff_run_id ||
        JSON.stringify(slot.workspace_recovery) !== recovery
      )
        return null;
      // Release this failed claim's lease, not the protected checkout or its recovery progress.
      return {
        fields: {
          ...slotOwnershipReleaseFields(),
          lifecycle: 'held',
          phase: 'occupied',
          agent: 'idle',
          warm: Boolean(slot.warm),
          held_reason:
            typeof slot.held_reason === 'string'
              ? slot.held_reason
              : 'Workspace recovery is pending',
        },
        endsOwnership: true,
      };
    });
  };
  // Ownership binds in the SAME claim write — EXCEPT for the nudge
  // takeover, which must leave current_run_id with the prior run:
  // nudgeDispatch's handoff re-reads the owner to terminalize it only
  // after delivery succeeds, and rebinding here would make it terminalize
  // the wrong (new) run while the prior worker keeps running.
  const fields: Record<string, unknown> = {
    lifecycle: 'busy',
    phase,
    // Takeover reserves the handoff instead of rebinding ownership. An
    // ordinary claim consumes the claimant's own reservation (fresh reuse
    // fences with one before teardown); a foreign one was refused above.
    ...(reservation ? { handoff_run_id: runId } : { current_run_id: runId, handoff_run_id: null }),
    ...(agent ? { agent } : {}),
  };
  // What the claim overwrote, read inside the same serialized write.
  let overwritten: Record<string, unknown> = {};
  // The owner a reservation was taken beside; the undo only restores beside it.
  let ownerBefore: unknown = null;
  let capRefusal: string | null = null;
  const claim = await claimIf(
    slotId,
    (slot, slots) => {
      if (!slotClaimAllowed(slot, runId, generation, runLookup, Boolean(opts?.takeoverLiveOwner)))
        return false;
      capRefusal =
        opts?.machineCap && !reservation
          ? machineRunCapRefusal(opts.machineCap, slotId, slots ?? [slot])
          : null;
      if (capRefusal) return false;
      overwritten = snapshotSlotFields(slot, fields);
      ownerBefore = slot.current_run_id ?? null;
      // Transfer a retained delivery's stopped-server obligation before epoch advances.
      if (
        opts?.takeoverLiveOwner &&
        phase === 'working' &&
        slot.idle_devserver_epoch === slot.slot_epoch &&
        Array.isArray(slot.idle_devservers)
      )
        fields.idle_devserver_epoch = nextSlotEpoch(slot);
      return true;
    },
    fields,
  );
  if (!claim.claimed) {
    // Selection waits for a capped machine; send the run back to it.
    if (capRefusal) throw slotClaimRefusedError(slotId, capRefusal, true);
    let row = await readRow(slotId);
    if (row?.workspace_recovery && row.current_run_id === runId) {
      const released = await releaseRecoveryClaim(row);
      if (released.applied) row = await readRow(slotId);
    }
    if (slotClaimAttemptEnded(runLookup(runId), generation)) throw runChangedError(runId, slotId);
    const blocker = row ? slotClaimBlocker(row, runId, runLookup) : null;
    throw slotClaimRefusedError(
      slotId,
      blocker
        ? await describeSlotClaimBlocker(slotId, blocker, listSlotRuns)
        : 'slot changed hands during the claim',
      // A hold the previous run's cleanup is about to clear sends the run back to selection,
      // whose preview waits for it on a pinned slot.
      !blocker ||
        blocker.kind === 'live-owner' ||
        workspaceRecoveryInFlight(slotId, row) ||
        (blocker.kind === 'occupied' && (await cleanupHoldClearsSoon(slotId, row, cleanupHoldRun))),
    );
  }
  // The predicate passed, but a cancel, pause or replay can still land while
  // the write is being renamed into place. That cleanup fenced the slot at the
  // pre-claim epoch, so it can no longer clear this claim: undo it here. Each
  // undo is fenced on the epoch this claim wrote (a later claim, even this
  // run's own replayed attempt, bumps it) and on the claim still standing.
  // - Ordinary claim: the run owns the slot, so reset it, keeping `warm`. A
  //   cancel teardown that already fenced it as releasing finishes its own
  //   release.
  // - Reservation (takeover or fresh reuse): the owner and its worker were
  //   never this run's, and nobody else will clear a busy row this run does
  //   not own. In one serialized write, each part on its own: drop this
  //   run's reservation if it still stands, whatever else changed (an owner
  //   that moved to ci-watch must not keep a dead reservation); and restore
  //   the busy/phase this claim wrote while the row still shows it beside the
  //   same owner, even when a native cancel already dropped the reservation.
  //   `agent` is restored only if it still holds the claimed value, so an
  //   owner's newer write (ci-watch, an agent-only completion) is kept.
  //   `warm` and `current_run_id` were never touched.
  if (slotClaimAttemptEnded(runLookup(runId), generation)) {
    if (reservation) {
      await transition(slotId, (slot) => {
        if (slot.slot_epoch !== claim.epoch) return null;
        const undo: Record<string, unknown> = {};
        if (slot.handoff_run_id === runId) undo.handoff_run_id = null;
        if (
          (slot.current_run_id ?? null) === ownerBefore &&
          slot.lifecycle === 'busy' &&
          slot.phase === phase
        ) {
          undo.lifecycle = overwritten.lifecycle;
          undo.phase = overwritten.phase;
          if (agent && slot.agent === agent) undo.agent = overwritten.agent;
        }
        return Object.keys(undo).length > 0 ? { fields: undo } : null;
      });
    } else {
      const row = await readRow(slotId);
      if (row?.workspace_recovery) await releaseRecoveryClaim(row, claim.epoch ?? -1);
      else
        await resetIf(
          slotId,
          (slot) =>
            slot.slot_epoch === claim.epoch &&
            slot.current_run_id === runId &&
            slot.phase !== SLOT_PHASE_RELEASING,
          Boolean(row?.warm),
        );
    }
    throw runChangedError(runId, slotId);
  }
}

// A guard that clears on a slot reading ready changes what selection may pick: announce it
// as a slot change, so a run waiting in the slot picker re-checks.
activePrepareSlots.onCleared((slotId) => resourceRevisions.advance({ family: 'slot', slotId }));

/**
 * Free slots split by whether a prepare guard still holds them. A guarded slot is skipped,
 * not picked and then refused at prepare ('already preparing', 1b542e2f on macpro-mmt-4).
 */
export function splitGuardedFreeSlots<
  S extends Pick<SlotStatus, 'slot' | 'missingFromPool' | 'lifecycle' | 'agent' | 'enabled'>,
>(
  slots: readonly S[],
  guarded: (slotId: string) => boolean = (slotId) => activePrepareSlots.has(slotId),
): { free: S[]; guarded: string[] } {
  const free: S[] = [];
  const held: string[] = [];
  for (const slot of slots) {
    if (!isFreeSlot(slot)) continue;
    if (guarded(slot.slot)) held.push(slot.slot);
    else free.push(slot);
  }
  return { free, guarded: held };
}

/** How long an explicit slot pick waits for an in-flight release to land. */
export const EXPLICIT_SLOT_RELEASE_WAIT_MS = 5 * 60 * 1000;
/**
 * How long a pinned slot waits for the previous run's cleanup. The held-slot pass retries that
 * cleanup every minute and does not count the waiting pin as the slot's holder.
 */
export const CLEANUP_HOLD_WAIT_MS = 2 * 60 * 1000;
const EXPLICIT_SLOT_RELEASE_POLL_MS = 2000;

/**
 * A refused claim. `conflict` marks a slot another live run holds (or that changed hands):
 * that run ends by itself, so find-slot selects again rather than failing the run.
 */
function slotClaimRefusedError(slotId: string, holder: string, conflict = false): Error {
  return Object.assign(
    new Error(`Slot ${slotId} cannot be claimed: ${holder} — pick a slot again`),
    { code: SLOT_CLAIM_REFUSED_CODE, ...(conflict ? { claimConflict: { slotId, holder } } : {}) },
  );
}

function slotClaimConflict(error: unknown): { slotId: string; holder: string } | undefined {
  const conflict = (error as { claimConflict?: { slotId: string; holder: string } } | null)
    ?.claimConflict;
  return isSlotClaimRefusedError(error) ? conflict : undefined;
}

const SLOT_CLAIM_CONFLICT_POLL_MS = 5_000;

/** The attempt lost the run (cancel, pause, replay); it never owned the slot. */
function runChangedError(runId: string, slotId: string): Error {
  return Object.assign(
    new Error(`Run ${runId.slice(0, 8)} changed while waiting for slot ${slotId}`),
    { code: SLOT_CLAIM_REFUSED_CODE },
  );
}

/**
 * The find-slot claim CAS predicate, evaluated inside the serialized status
 * write. The run is re-read there as well: a cancel, pause or replay can land
 * after the step's last guard (pressure-ref persistence, the claim's write
 * queue), and a claim written for a superseded attempt leaves the slot busy
 * under a run that will never release it.
 *
 * Release, occupancy and a foreign handoff reservation block every claim — a
 * second takeover would otherwise deliver a second prompt into the same
 * worker and split-brain it. Exclusive by default: two selections racing over
 * one free snapshot must not both succeed. The takeover mode is the exception
 * — it deliberately claims over a live worker, either for an operator-approved
 * nudge (prior run terminalized by nudgeDispatch after delivery) or as the
 * fresh-reuse fence taken before the prior worker is destroyed.
 */
export function slotClaimAllowed(
  slot: Readonly<Record<string, unknown>>,
  runId: string,
  generation: number,
  runLookup: (id: string) => Pick<Run, 'status' | 'engineState'> | undefined,
  takeoverLiveOwner: boolean,
): boolean {
  if (slotClaimAttemptEnded(runLookup(runId), generation)) return false;
  const blocker = slotClaimBlocker(slot, runId, runLookup);
  return blocker === null || (takeoverLiveOwner && blocker.kind === 'live-owner');
}

/**
 * Affinity only prefers a held slot already on the PR's branch. When that slot refuses its claim
 * (an occupancy hold, a recovery in flight), the run selects among the other slots instead of
 * failing; the refusal is returned for the step inputs.
 */
async function claimAffinitySlot(
  slotId: string,
  runId: string,
  generation: number,
  context: Pick<FindSlotStepContext, 'broadcastFn' | 'createEngineDecision'>,
): Promise<string | null> {
  try {
    await claimSelectedSlot(slotId, runId, generation, context, 'preparing');
    return null;
  } catch (error) {
    // Only a refused claim falls back; an operator's abort or a run that changed still stops.
    if (!isSlotClaimRefusedError(error) || slotClaimAttemptEnded(getRun(runId), generation))
      throw error;
    // As after a lost claim: the attempt bound the slot and spent the preview's pressure
    // admission first, so the fallback pick starts unbound and is admitted afresh.
    updateRun(runId, { slotId: null, pressureAdmissionRef: undefined });
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[run-engine] affinity slot ${slotId} refused, selecting another: ${reason}`);
    return reason;
  }
}

function slotClaimAttemptEnded(
  run: Pick<Run, 'status' | 'engineState'> | undefined,
  generation: number,
): boolean {
  return runSupersededSince(run, generation) || Boolean(run && isTerminalRunStatus(run.status));
}

/** Reclaim can restore a blind trial's Git; the saved repo verdict predates that restore. */
async function reclaimCancelledSlotForSelection(
  slotId: string,
  requestingRunId: string,
): Promise<boolean> {
  if (!(await reclaimCancelledSlot(slotId, requestingRunId))) return false;
  const probe = await reprobeSlotRepoBlocker(await loadSlotVars(slotId));
  if (!probe.readable)
    throw new Error(`Slot ${slotId}: cannot re-probe reclaimed repo: ${probe.error}`);
  return true;
}

/**
 * Guard an already chosen slot before preview. A release gets a bounded queue wait, and so
 * does a pinned slot whose finished run's cleanup waits on a process still exiting.
 * A live owner becomes a claim conflict: the caller reselects an automatic pick
 * or waits for its pin. Handoffs and other occupied holds are refused. Cancel, pause or
 * replay stops this attempt. Unconstrained scoring previews directly.
 */
export async function previewWhenSlotClaimable<T>(
  runId: string,
  generation: number,
  slotId: string | undefined,
  preview: () => Promise<T>,
  deps: {
    readRow?: (slotId: string) => Promise<Readonly<Record<string, unknown>> | null>;
    runLookup?: (id: string) => Pick<Run, 'status' | 'engineState'> | undefined;
    listSlotRuns?: () => Promise<SlotHistoryRun[]>;
    now?: () => number;
    sleep?: (ms: number) => Promise<unknown>;
    timeoutMs?: number;
    reclaimCancelled?: typeof reclaimCancelledSlot;
    wrapWait?: <W>(wait: () => Promise<W>) => Promise<W>;
    /** An in-process prepare, recovery or upkeep still holds the slot's prepare guard. */
    preparing?: (slotId: string) => boolean;
    /** The slot is the run's own pin, so it may wait for the previous run's cleanup. */
    waitForCleanupHold?: boolean;
    cleanupHoldRun?: CleanupHoldLookup;
    cleanupHoldTimeoutMs?: number;
  } = {},
): Promise<T> {
  if (!slotId) return preview();
  const {
    readRow = readSlotRow,
    runLookup = getRun,
    listSlotRuns = getAllRunsWithArchived,
    now = Date.now,
    sleep = delay,
    timeoutMs = EXPLICIT_SLOT_RELEASE_WAIT_MS,
    reclaimCancelled = reclaimCancelledSlotForSelection,
    wrapWait = (wait) => awaitAsQueueTime(runId, 'find-slot', wait),
    preparing = (id) => activePrepareSlots.has(id),
    waitForCleanupHold = false,
    cleanupHoldRun = getRunWithArchived,
    cleanupHoldTimeoutMs = CLEANUP_HOLD_WAIT_MS,
  } = deps;
  const assertRunUnchanged = () => {
    if (runSupersededSince(runLookup(runId), generation)) throw runChangedError(runId, slotId);
  };
  const blockerOf = (row: Readonly<Record<string, unknown>> | null) =>
    row ? slotClaimBlocker(row, runId, runLookup) : null;
  const refuse = async (blocker: NonNullable<ReturnType<typeof slotClaimBlocker>>) =>
    slotClaimRefusedError(
      slotId,
      await describeSlotClaimBlocker(slotId, blocker, listSlotRuns),
      blocker.kind === 'live-owner',
    );

  await reclaimCancelled(slotId, runId);
  assertRunUnchanged();
  let row = await readRow(slotId);
  let blocker = blockerOf(row);
  const cleanupHeld = async (
    currentRow: Readonly<Record<string, unknown>> | null,
    current: typeof blocker,
  ) =>
    waitForCleanupHold &&
    current?.kind === 'occupied' &&
    (await cleanupHoldClearsSoon(slotId, currentRow, cleanupHoldRun));
  // A slot mid-release, or one that reads free while a prepare guard still holds it (it would
  // refuse this run's prepare 'already preparing', 1b542e2f), is waited for, not refused.
  // One classification per read: the cleanup check may look the leaver up in the archive.
  const waitReason = async (
    currentRow: Readonly<Record<string, unknown>> | null,
    current: typeof blocker,
  ): Promise<'cleanup' | 'release' | null> =>
    (await cleanupHeld(currentRow, current))
      ? 'cleanup'
      : current?.kind === 'releasing' || (!current && preparing(slotId))
        ? 'release'
        : null;
  let reason = await waitReason(row, blocker);
  if (reason) {
    // One read decides both whether to wait and whether it counts as queue time.
    blocker = await wrapWait(async () => {
      const deadline = now() + timeoutMs;
      // The held-slot pass fences the slot while it retries the cleanup, so the hold and a
      // release alternate: the cleanup bound runs from the first hold seen, not per phase.
      let cleanupSince: number | undefined;
      let current = blocker;
      while (reason) {
        if (reason === 'cleanup' && current) {
          cleanupSince ??= now();
          if (now() - cleanupSince >= cleanupHoldTimeoutMs) {
            const minutes = Math.round(cleanupHoldTimeoutMs / 60_000);
            throw slotClaimRefusedError(
              slotId,
              `${await describeSlotClaimBlocker(slotId, current, listSlotRuns)}; still held after ${minutes}m`,
            );
          }
        } else if (now() >= deadline) {
          const minutes = Math.round(timeoutMs / 60_000);
          throw slotClaimRefusedError(
            slotId,
            current?.kind === 'releasing'
              ? `${current.detail}, still releasing after ${minutes}m`
              : `Slot ${slotId} is still preparing after ${minutes}m`,
          );
        }
        await sleep(EXPLICIT_SLOT_RELEASE_POLL_MS);
        assertRunUnchanged();
        row = await readRow(slotId);
        current = blockerOf(row);
        reason = await waitReason(row, current);
      }
      return current;
    });
  }
  if (blocker) throw await refuse(blocker);
  assertRunUnchanged();
  let result: T;
  try {
    result = await preview();
  } catch (error) {
    // A rival that claimed the slot after the release landed fails preview
    // with a generic "busy"/"working"; name the holder instead.
    const rival = blockerOf(await readRow(slotId));
    if (rival) throw await refuse(rival);
    throw error;
  }
  assertRunUnchanged();
  return result;
}

/**
 * Sustained-pressure gate for engine decision-path slot bindings (operator
 * "Use Selected Slot" picks and held-slot affinity reuse). These paths claim
 * a slot without going through dispatchPreview, so a generic human pick must
 * not bypass a pressure rejection: run the same explicit-slot admission with
 * the run's persisted override principal and reject stale/ref/mismatch
 * exactly like execution does, before any updateRun/claim/reset.
 */
async function assertEngineBoundSlotPressureAdmitted(
  runId: string,
  run: Pick<Run, 'pressureOverride' | 'pressureAdmissionRef'>,
  machine: string,
): Promise<void> {
  const storedOverride = run.pressureOverride;
  // Lightweight in-memory capture: pre-mutation guards always read CURRENT
  // ring/health state directly, never a settled snapshot cache, and never pay
  // resource resolution or tmux attribution.
  const decision = capturePressureAdmissionDecisionsLightweight(
    [machine],
    storedOverride
      ? {
          override: {
            machine: storedOverride.machine,
            pressureGeneration: storedOverride.pressureGeneration,
            reason: storedOverride.reason,
          },
          principalId: storedOverride.principalId,
        }
      : {},
  ).get(machine);
  const refreshedPreviewRef = refreshedAdmissionRefForAdmittedPreview(
    run.pressureAdmissionRef,
    decision,
  );
  if (refreshedPreviewRef) {
    console.warn(
      `[run-engine] pressure preview generation moved (${run.pressureAdmissionRef?.pressureGeneration} -> ${refreshedPreviewRef.pressureGeneration}) on ${refreshedPreviewRef.machine}; still admitted, launching`,
    );
    updateRun(runId, { pressureAdmissionRef: refreshedPreviewRef });
  }
  const outcome = resolveExecutePressureOutcome({
    machine,
    decision,
    storedOverride,
    admissionRef: getRun(runId)?.pressureAdmissionRef ?? run.pressureAdmissionRef,
  });
  if (outcome.rejection) throw new PressureAdmissionRejectedError(outcome.rejection);
  await consumeRunPressureAdmissionRef(runId, getRun(runId) ?? run);
}

/** Fresh preview identity when the same machine's generation rotated but it
 * is still admitted; otherwise null. A machine change is not a refresh. */
export function refreshedAdmissionRefForAdmittedPreview(
  clientAdmissionRef: Run['pressureAdmissionRef'],
  pressureAdmission:
    | {
        outcome: string;
        state?: string;
        machine: string;
        evidence: { generation: string | null };
      }
    | null
    | undefined,
): { machine: string; pressureGeneration: string } | null {
  if (!clientAdmissionRef) return null;
  if (pressureAdmission?.outcome !== 'admitted') return null;
  if (pressureAdmission.state === 'override' || pressureAdmission.state === 'disabled') {
    return null;
  }
  if (clientAdmissionRef.machine !== pressureAdmission.machine) return null;
  const generation = pressureAdmission.evidence.generation;
  if (!generation || clientAdmissionRef.pressureGeneration === generation) return null;
  return { machine: pressureAdmission.machine, pressureGeneration: generation };
}

/** Consume a validated client preview identity: audit-stamp `consumedAt` on
 * the persisted ref so a long PREPARE cannot fail green-to-green at the
 * execute recompute, while an unconsumed ref remains enforced there. */
async function consumeRunPressureAdmissionRef(
  runId: string,
  run: Pick<Run, 'pressureAdmissionRef'>,
): Promise<void> {
  const ref = run.pressureAdmissionRef;
  if (!ref || ref.consumedAt) return;
  const updated = updateRun(runId, {
    pressureAdmissionRef: consumedPressureAdmissionRef(ref),
  });
  await persistRunNow(updated, 'pressure-admission-ref-consumption');
}

/**
 * Whether a refused claim waits for this slot. The queue's own pick within a wider allowlist is
 * not the caller's pin: a lost claim there selects again within the allowlist instead of waiting.
 */
function claimConflictPinned(
  run: Pick<Run, 'queuedAt' | 'allowedSlots'>,
  automaticLoadPinned: boolean,
): boolean {
  return run.queuedAt && run.allowedSlots && run.allowedSlots.length > 1
    ? false
    : automaticLoadPinned;
}

/**
 * `generation` is the engine attempt running this step: a cancel, pause or
 * replay that moves the run off it owns the run, and no claim may land for it.
 */
export async function executeFindSlotStep(
  runId: string,
  run: Run,
  generation: number,
  context: FindSlotStepContext,
): Promise<StepIO> {
  if (run.requestedSlotId === undefined)
    run = updateRun(runId, { requestedSlotId: requestedRunSlotId(run) });
  // An operator's pick stays the pick after Continue, whichever attempt resumes the step.
  const pick = run.slotId ? undefined : continuedOperatorPick(run);
  if (pick) run = updateRun(runId, { slotId: pick, requestedSlotId: pick });
  let automaticLoadPinned = isPinnedSlotSelection(run);
  const conflictPinned = claimConflictPinned(run, automaticLoadPinned);
  const requestedSlotId = run.slotId;
  let hostLoadWaitReason: string | undefined;
  let slotClaimWaitReason: string | undefined;
  for (;;) {
    let result: FindSlotAttempt;
    try {
      result = await findSlotAttempt(runId, run, generation, context, automaticLoadPinned);
    } catch (error) {
      if (error instanceof AppBindingContinued && !runSupersededSince(getRun(runId), generation)) {
        // As after a lost claim: an operator's pick stays the pick, so the restart claims
        // that slot or fails on it and scoring never swaps in another. An unpinned restart
        // may land on another machine, so its preview is admitted afresh.
        if (error.operatorPick) {
          updateRun(runId, { slotId: error.slotId, requestedSlotId: error.slotId });
          automaticLoadPinned = true;
        } else if (!getRun(runId)!.slotId) {
          updateRun(runId, { pressureAdmissionRef: undefined });
        }
        run = getRun(runId)!;
        continue;
      }
      const conflict = slotClaimConflict(error);
      if (!conflict || runSupersededSince(getRun(runId), generation)) throw error;
      // An operator's pick in this attempt pins it like a requested slot.
      const pinned = conflictPinned || operatorPickedSlot(getRun(runId)!) === conflict.slotId;
      // Another run claimed the slot first (two dispatches picked it together). Selection runs
      // again instead of failing the run; a pinned run waits until its slot can be claimed.
      slotClaimWaitReason = `${pinned ? 'Waiting for' : 'Lost'} slot ${conflict.slotId}: ${conflict.holder}`;
      // The lost attempt bound the slot and spent the preview's pressure admission first. A pin
      // keeps both; a new selection starts from the request and is admitted afresh.
      updateRun(
        runId,
        pinned
          ? { slotId: requestedSlotId ?? conflict.slotId }
          : { slotId: null, pressureAdmissionRef: undefined },
      );
      // Later attempts select under the policy of what they now are: a pin or a fresh pick.
      automaticLoadPinned = pinned;
      updateRunStep(runId, 'find-slot', {
        inputs: {
          ...getRun(runId)?.steps.find((step) => step.name === 'find-slot')?.inputs,
          slotClaimWaitReason,
        },
      });
      await awaitAsQueueTime(runId, 'find-slot', () =>
        pinned ? waitUntilSlotClaimable(conflict.slotId, runId, generation) : delay(1_000),
      );
      if (runSupersededSince(getRun(runId), generation))
        throw runChangedError(runId, conflict.slotId);
      run = getRun(runId)!;
      continue;
    }
    if (result.slotAvailabilityChanged) {
      if (runSupersededSince(getRun(runId), generation))
        throw runChangedError(runId, run.slotId ?? 'selection');
      run = getRun(runId)!;
      continue;
    }
    if (slotClaimWaitReason)
      result = { ...result, inputs: { ...result.inputs, slotClaimWaitReason } };
    const appBinding = result.hostLoadWait ? undefined : acceptedAppBinding(getRun(runId));
    if (appBinding) result = { ...result, outputs: { ...result.outputs, appBinding } };
    if (!result.hostLoadWait)
      return hostLoadWaitReason
        ? { ...result, inputs: { ...result.inputs, hostLoadWaitReason } }
        : result;
    const { reason, slotId } = result.hostLoadWait;
    hostLoadWaitReason = reason;
    updateRunStep(runId, 'find-slot', {
      inputs: { ...result.inputs, hostLoadWaitReason },
    });
    if (runSupersededSince(getRun(runId), generation)) throw runChangedError(runId, slotId);
    await awaitAsQueueTime(runId, 'find-slot', async () => {
      await sleepUntilDrainEnds(runId, 5_000, delay);
      if (runSupersededSince(getRun(runId), generation)) throw runChangedError(runId, slotId);
    });
    // Retry full selection so source refusals, capabilities and fleet eligibility
    // recover together, without retaining a snapshot across load waits.
    run = getRun(runId)!;
  }
}

/**
 * Poll the slot row (no selection work) until the slot can be claimed. A live holder ends by
 * itself, so that wait is unbounded; so does a workspace recovery, which holds the slot only
 * while it runs (a failed one is held for an operator and no longer reads as running). The slot
 * still busy under the ended run is bounded like an explicit pick's release. A release in
 * progress is left to the explicit pick's own bounded wait, a cancelled holder to selection's
 * reclaim, and any other blocker to selection to report.
 */
async function waitUntilSlotClaimable(slotId: string, runId: string, generation: number) {
  let teardownSince: number | undefined;
  for (;;) {
    if (runSupersededSince(getRun(runId), generation)) throw runChangedError(runId, slotId);
    const row = await readSlotRow(slotId);
    // A pin waits out a recovery on its slot rather than meeting its refusal again at once.
    if (workspaceRecoveryInFlight(slotId, row)) {
      await delay(SLOT_CLAIM_CONFLICT_POLL_MS);
      continue;
    }
    const blocker = row ? slotClaimBlocker(row, runId, getRun) : null;
    const owner =
      row && typeof row.current_run_id === 'string' ? getRun(row.current_run_id) : undefined;
    const tearingDown =
      !blocker &&
      row?.lifecycle !== 'ready' &&
      owner !== undefined &&
      isTerminalRunStatus(owner.status) &&
      owner.status !== 'cancelled';
    if (blocker?.kind === 'live-owner') teardownSince = undefined;
    else {
      if (!tearingDown) return;
      teardownSince ??= Date.now();
      if (Date.now() - teardownSince >= EXPLICIT_SLOT_RELEASE_WAIT_MS) return;
    }
    await delay(SLOT_CLAIM_CONFLICT_POLL_MS);
  }
}

let pickerFleetRead: Promise<FleetStatus> | undefined;

/** All waiting pickers share an in-flight read of the same canonical fleet. */
function readSlotPickerFleet(): Promise<FleetStatus> {
  return (pickerFleetRead ??= loadFleetStatus().finally(() => {
    pickerFleetRead = undefined;
  }));
}

let pickerPoliciesRead: Promise<Record<string, SlotScoringProjectConfig>> | undefined;

function readSlotPickerPolicies(): Promise<Record<string, SlotScoringProjectConfig>> {
  return (pickerPoliciesRead ??= loadProjectConfigs()
    .then(projectConfigsFromProjects)
    .finally(() => {
      pickerPoliciesRead = undefined;
    }));
}

/**
 * Persist the automatic load exclusions before any wait. Returns the wait for a pinned slot
 * whose machine is excluded anyway: only a drain does that, and the pin waits before any slot
 * work instead of claiming a slot its node refuses.
 */
async function recordHostLoadSelection(
  runId: string,
  inputs: Record<string, unknown>,
  slots: readonly SlotStatus[],
  automaticLoads: SlotSelectionOptions['automaticLoads'],
): Promise<SlotLoadWait | undefined> {
  if (automaticLoads?.size) {
    inputs.hostLoadSelection = Object.fromEntries(automaticLoads);
    // Persist exclusions before waiting when every allowed node is overloaded.
    updateRunStep(runId, 'find-slot', { inputs });
    await persistRunNow(getRun(runId)!, 'find-slot host load selection');
  }
  const slotId = getRun(runId)?.slotId;
  const machine = slots.find((slot) => slot.slot === slotId)?.machine;
  const load = machine ? automaticLoads?.get(machine) : undefined;
  return slotId && load?.skipped ? { slotId, reason: load.reason } : undefined;
}

/** Keep one decision asleep until its project's observed availability actually changes. */
export async function waitForSlotPickerChange(
  runId: string,
  generation: number,
  slotIds: ReadonlySet<string>,
  initialAvailability: string,
  readAvailability: (reloadSelectionPolicy: boolean) => Promise<string>,
  decide: (onWaiting: (decisionId: string) => void) => Promise<string>,
  revisions: GatewayResourceRevisions = resourceRevisions,
): Promise<string> {
  if (runSupersededSince(getRun(runId), generation)) return 'abort';
  let active = true;
  let refreshing = false;
  let dirty = false;
  let configurationDirty = false;
  let ownedDecisionId: string | undefined;
  let rejectRefresh!: (error: unknown) => void;
  const failure = new Promise<never>((_resolve, reject) => {
    rejectRefresh = reject;
  });
  const stop = () => {
    if (ownedDecisionId) resolveEngineDecision(ownedDecisionId, 'abort');
  };
  const refresh = async () => {
    if (refreshing || !active || !ownedDecisionId) return;
    refreshing = true;
    try {
      do {
        dirty = false;
        const reloadSelectionPolicy = configurationDirty;
        configurationDirty = false;
        if (runSupersededSince(getRun(runId), generation)) {
          stop();
          return;
        }
        if (!hasEngineDecisionWaiter(ownedDecisionId)) return;
        const availability = await readAvailability(reloadSelectionPolicy);
        if (!active) return;
        if (runSupersededSince(getRun(runId), generation)) {
          stop();
          return;
        }
        if (availability !== initialAvailability) {
          resolveEngineDecision(ownedDecisionId, 'retry');
          return;
        }
      } while (dirty && active);
    } catch (error) {
      rejectRefresh(error);
    } finally {
      refreshing = false;
    }
  };
  const unsubscribe = revisions.subscribe(({ changes }) => {
    if (!active) return;
    const current = getRun(runId);
    if (changes.some(({ key }) => key.family === 'run' && key.runId === runId)) {
      if (runSupersededSince(current, generation)) stop();
      // Run progress does not change fleet availability; only cancellation owns this wake.
      return;
    }
    if (
      !changes.some(
        ({ key }) =>
          (key.family === 'slot' && slotIds.has(key.slotId)) ||
          (key.family === 'slots' && key.project === current?.project) ||
          (key.family === 'configuration' && (!key.project || key.project === current?.project)),
      )
    )
      return;
    // Farm configuration keys include pool membership; compare observed eligibility facts
    // before retrying, so another project's templates/learnings do not rerun selection.
    configurationDirty ||= changes.some(
      ({ key }) =>
        key.family === 'configuration' && (!key.project || key.project === current?.project),
    );
    dirty = true;
    void refresh();
  });
  try {
    const result = decide((decisionId) => {
      ownedDecisionId = decisionId;
      dirty = true;
      void refresh();
    });
    return await Promise.race([result, failure]);
  } finally {
    active = false;
    unsubscribe();
    stop();
  }
}

async function findSlotAttempt(
  runId: string,
  run: Run,
  generation: number,
  context: FindSlotStepContext,
  automaticLoadPinned: boolean,
): Promise<FindSlotAttempt> {
  // A pinned slot is already chosen: its app is asked about before anything else runs.
  if (run.slotId) await confirmAppBinding(run, run.slotId, context.createEngineDecision);
  if (run.sourcePlan && run.slotId) {
    const pool = (await loadPoolConfigs()).find((pool) =>
      pool.slots.some((slot) => slot.id === run.slotId),
    );
    if (!pool) throw new SourceAdmissionRefusal('Requested slot has no source execution node');
    await refreshRunSourcePlan(runId, { nodeId: pool.machine, slotId: run.slotId });
  }
  if (canReconcileReviewQaRun(run)) {
    const project = await loadProjectConfig(run.project);
    const current = getRun(runId);
    if (
      !current ||
      (current.engineState?.generation ?? 0) !== generation ||
      !canReconcileReviewQaRun(current)
    )
      throw new Error('Run changed while resolving its Review/QA migration');
    run = current;
    try {
      const patch = reviewQaMigrationPatch(current, project?.qa, project?.workflowDefaults);
      if (patch) {
        run = updateRun(runId, patch);
        await persistRunNow(run, 'review-qa-migration');
        const persisted = getRun(runId);
        if (
          !persisted ||
          (persisted.engineState?.generation ?? 0) !== generation ||
          !canReconcileReviewQaRun(persisted)
        )
          throw new Error('Run changed while persisting its Review/QA migration');
        run = persisted;
      }
    } catch (error) {
      if (!(error instanceof ReviewQaConfigurationError)) throw error;
      throw new BlockedRunError(error.message, 'review-qa-needs-configuration');
    }
  }
  const strictModel = resolveStrictAccountDispatchModel(run.metrics.runner, run.metrics.model, {
    hasNativeProfile: Boolean(run.nativeProfile),
  });
  if (strictModel && strictModel !== run.metrics.model) {
    run = updateRun(runId, { metrics: { ...run.metrics, model: strictModel } });
  }
  if (run.nativeProfile) {
    await inspectNativeWorkerProfile(run.nativeOwnerPrincipalId!, run.nativeProfile);
    const allowedSlots = await nativeProfileAllowedSlots(
      run.nativeProfile,
      run.allowedSlots ?? undefined,
    );
    if (run.slotId && !allowedSlots.includes(run.slotId))
      throw new Error('Selected slot does not belong to the native profile execution node');
    run = updateRun(runId, { allowedSlots });
    await persistRunNow(run, 'native profile slot eligibility');
  }
  if (run.skillsSourceOverride) {
    const { hasProjectSlots, localSlotIds } = await localSkillsOverrideAllowedSlots(
      run.project,
      run.allowedSlots ?? undefined,
    );
    if (hasProjectSlots && localSlotIds.length === 0) {
      throw new Error(
        `Local skillsSourceOverride (${run.skillsSourceOverride.resolvedPath}) requires a slot on the gateway host, but project "${run.project}" has no eligible local slots.`,
      );
    }
    if (run.slotId && hasProjectSlots && !localSlotIds.includes(run.slotId)) {
      throw new Error(
        `Local skillsSourceOverride (${run.skillsSourceOverride.resolvedPath}) cannot be applied to remote slot "${run.slotId}": local Skills overrides require a slot on the gateway host.`,
      );
    }
    if (localSlotIds.length > 0) {
      run = updateRun(runId, { allowedSlots: localSlotIds });
      await persistRunNow(run, 'local skills override slot eligibility');
    }
  }
  const {
    broadcastFn,
    buildDispatchPreviewParamsForRun,
    createEngineDecision,
    determineSelectionMethodForRun,
    handleCollisionDecision,
    requiresCollisionPrecheck,
    resolveRunDispatchRunnerModel,
    setRunFlags,
  } = context;
  const inputs: Record<string, unknown> = {
    project: run.project,
    flowType: run.flowType,
    requestedSlotId: requestedRunSlotId(run) ?? undefined,
  };
  // ADR-054: a slot whose detached HEAD is a park's preserved workspace is
  // dispatchable, so scoring must not charge it the stale-branch penalty. Any
  // other detached slot still scores stale — its commits are unaccounted for.
  const parkPreserved = parkPreservedSlotIds(getAllRuns());

  // Collision precheck — runs before slot allocation, grading, task-file
  // creation, or worker prep. The precheck itself reads the tasks dir
  // (cheap readdir) to detect collisions early so the operator can redirect
  // to a prior run before any expensive resource is claimed. The same
  // decision is replayed at WRITE_TASK (deduplicated by createEngineDecision,
  // unless the colliding dir set changed — see canReplayCollisionDecision).
  // Dirs left only by attempts that ended before dispatch get no decision.
  if (requiresCollisionPrecheck(run.flowType)) {
    const { existingDirs, ticketSlug } = await precheckTaskDirCollision(run);
    if (existingDirs.length > 0) {
      // Returns 'create-new' to fall through; other actions throw.
      await handleCollisionDecision(runId, run, existingDirs, ticketSlug);
    }
  }

  // For PR-bound flows the run branch is the PR head. Resolve profile fit before any
  // branch-affinity shortcut so wizard nudge/fresh-reuse paths honor simulator resources
  // the same way the normal slot picker does.
  const branchFleet = await loadFleetStatus(true);
  const pressureDecisions = capturePressureAdmissionDecisionsLightweight([
    ...new Set(
      branchFleet.slots.filter((slot) => slot.project === run.project).map((slot) => slot.machine),
    ),
  ]);
  const automaticLoads = withMachineRunCaps(
    branchFleet.slots,
    automaticSlotLoads(pressureDecisions, undefined, automaticLoadPinned),
    automaticLoadPinned,
  );
  const pinWait = await recordHostLoadSelection(runId, inputs, branchFleet.slots, automaticLoads);
  if (pinWait) return { inputs, hostLoadWait: pinWait };
  const selectionReason = (machine: string) => automaticLoads?.get(machine)?.reason;
  const targetBranch = await resolveDispatchTargetBranch(
    {
      project: run.project,
      flowType: run.flowType,
      ticketOrPr: run.ticketOrPr,
      targetBranch:
        (run.flowType === 'review-pr' || run.flowType === 'pr-complete' || run.flowType === 'qa') &&
        run.branch
          ? run.branch
          : undefined,
    },
    { fleetSlots: branchFleet.slots, logPrefix: 'find-slot' },
  );
  // Explicit prepare only — profile-fit suggestions never rewrite FIND_SLOT eligibility.
  const requiredPrepareProfile = run.prepareProfile || null;
  const requiredCapabilities = run.engineState?.slotCapabilityRequirements?.capabilityIds;
  // Shortcuts keep the retained node context. Scored candidates below use
  // their individually planned node sources before reading the catalog.
  const capabilityCatalogs = run.slotId
    ? await withRunSources(run, () => slotCapabilityCatalogs([run.slotId!], requiredCapabilities), {
        planning: true,
      })
    : undefined;
  const capabilitySelection = { requiredCapabilities, capabilityCatalogs };
  // Strict account-catalog runners (Antigravity) validate named-profile models at the
  // owned launch boundary inside that profile; other runners retain placement-time admission.
  const skipAmbientModelNodeBlocker = Boolean(
    run.nativeProfile && runnerRequiresAccountResolvedModel(run.nativeProfile.runner),
  );
  const modelNodeSelection = {
    ...runExplicitRunnerModel(run),
    modelNodeBlocker: skipAmbientModelNodeBlocker ? undefined : runnerModelNodeBlocker,
    modelNodePreference: skipAmbientModelNodeBlocker ? undefined : runnerModelNodePreference,
  };
  const releasableBranchHolderIds = await inspectReleasableBranchHolders(
    branchFleet.slots,
    run.project,
    targetBranch,
    run.slotId ? [run.slotId] : run.allowedSlots,
  );
  // A run that skips prepare keeps the slot's checkout, so slot repo blockers do not apply.
  const skipPrepare = Boolean(run.engineState?.flags?.skipPrepare);

  // CI-watch warm-session handoff: chained follow-up already pinned to the parent's
  // keep-warm slot. Bind immediately so DISPATCH can probe the live worker; do not
  // require busy/agent=working eligibility (slot is typically held/ci-watch, agent idle).
  if (run.engineState?.flags?.warmSessionReuse && run.slotId) {
    const warmSlot = (await loadFleetStatus()).slots.find((s) => s.slot === run.slotId);
    if (!warmSlot) {
      throw new Error(
        `Warm-session reuse slot '${run.slotId}' not found in fleet; cannot hand off chained run`,
      );
    }
    if (warmSlot.lifecycle === 'manual' || warmSlot.lifecycle === 'disabled') {
      throw new Error(
        `Warm-session reuse slot '${run.slotId}' is ${warmSlot.lifecycle}; cannot hand off`,
      );
    }
    const blocked = slotClaimBlockedByRelease(warmSlot);
    if (blocked) {
      throw new Error(
        `Warm-session reuse slot '${run.slotId}' ${blocked === 'releasing' ? 'is mid-release' : 'remains occupied'}`,
      );
    }
    // Warm reuse still delivers a NEW task into the session. The same admission
    // gate as every other binding; the kill switch is the deliberate bypass.
    await assertEngineBoundSlotPressureAdmitted(runId, run, warmSlot.machine);
    // Take over the parent's ownership fence; DISPATCH decides warm vs fresh after liveness.
    await claimSelectedSlot(run.slotId, runId, generation, context, 'working', 'working', {
      takeoverLiveOwner: true,
    });
    return {
      inputs,
      outputs: {
        selectedSlot: run.slotId,
        selectionMethod: 'warm-session-reuse',
        selectionReason: selectionReason(warmSlot.machine),
        branch: warmSlot.branch ?? null,
        via: 'ci-watch-chain',
      },
    };
  }

  // Wizard-shortcut: when run.create was issued with `nudgeReuse: true` (operator picked
  // the busy branch-matched slot in the dispatch wizard), the slotId is already bound and
  // FIND_SLOT has no decision to make. Return immediately so DISPATCH can route through
  // nudgeDispatch — no fleet refresh, no candidate scoring, no card pop-up. Validation in
  // run.ts guarantees nudgeReuse + slotId travel together.
  //
  // TOCTOU protection: re-verify the slot is still nudge-eligible before short-circuiting.
  // The wizard click → run.create round-trip can take seconds; gateway restart recovery can
  // also rehydrate this branch with stale state. nudgeDispatch re-checks again at DISPATCH
  // time as belt-and-braces, but failing here gives the operator a usable error before any
  // pipeline state is mutated.
  if (run.engineState?.flags?.nudgeReuse && run.slotId) {
    const wizardSlot = (await loadFleetStatus()).slots.find((s) => s.slot === run.slotId);
    const allRuns = getAllRuns();
    const eligibilityFail = await verifyBranchAffinityNudgeStillEligible(
      wizardSlot,
      run.project,
      run.ticketOrPr,
      {
        familyId: run.familyId ?? null,
        lane: run.lane ?? null,
        variant: run.variant ?? null,
        allowedSlots: run.allowedSlots ?? null,
        // PR head branch the wizard resolved against pr.list — exact match wins regardless
        // of whether prHealth has been populated for the slot yet.
        targetBranch: targetBranch ?? null,
        requiredPrepareProfile,
        activeRunIds: activeRunIds(allRuns, runId),
        ...capabilitySelection,
      },
    );
    if (eligibilityFail) {
      throw new Error(
        `Branch-affinity nudge no longer valid: ${eligibilityFail}. Pick a slot again.`,
      );
    }
    // A nudge delivers a NEW task into the busy worker. It is gated like every
    // other binding for spec consistency; the kill switch is the bypass.
    if (wizardSlot) await assertEngineBoundSlotPressureAdmitted(runId, run, wizardSlot.machine);
    // Reserve the handoff exactly like the decision-card path: without this,
    // two wizard nudges racing the same worker would both deliver.
    await claimSelectedSlot(run.slotId, runId, generation, context, 'working', 'working', {
      takeoverLiveOwner: true,
    });
    return {
      inputs,
      outputs: {
        selectedSlot: run.slotId,
        selectionMethod: 'nudge',
        selectionReason: wizardSlot ? selectionReason(wizardSlot.machine) : undefined,
        branch: wizardSlot?.branch ?? null,
        via: 'wizard',
      },
    };
  }

  // freshReuse wizard-shortcut: operator picked an active branch-matched worker or an
  // unowned warm slot. Re-verify that no other active Run took ownership between the
  // wizard click and run.create, then hard-kill the prior runner BEFORE PREPARE runs.
  // Without this teardown order, PREPARE's git reset / checkout / dependency install
  // would race the still-writing worker in the same worktree and corrupt slot state.
  // The standard fresh-dispatch pipeline (PREPARE → DISPATCH) takes over after the slot
  // is quiescent.
  if (run.engineState?.flags?.freshReuse && run.slotId) {
    const liveFleet = await loadFleetStatus();
    const wizardSlot = liveFleet.slots.find((s) => s.slot === run.slotId);
    const modelBlocker = wizardSlot ? slotModelNodeBlocker(wizardSlot, modelNodeSelection) : null;
    if (modelBlocker)
      throw new Error(`Fresh-reuse no longer valid: ${modelBlocker}. Pick a slot again.`);
    const allRuns = getAllRuns();
    const otherActiveSlotIds = activeRunSlotIds(allRuns, runId);
    const replaceableWarm = Boolean(
      wizardSlot &&
      isReplaceableWarmSlot(wizardSlot, otherActiveSlotIds, activeRunIds(allRuns, runId)),
    );
    const becameFree = Boolean(
      wizardSlot && isFreeSlot(wizardSlot) && !otherActiveSlotIds.has(wizardSlot.slot),
    );
    let eligibilityFail: string | null = null;
    if (!wizardSlot) {
      eligibilityFail = `slot '${run.slotId}' is no longer in the fleet`;
    } else if (wizardSlot.project !== run.project) {
      eligibilityFail = `slot belongs to ${wizardSlot.project}, not ${run.project}`;
    } else if (run.allowedSlots?.length && !run.allowedSlots.includes(wizardSlot.slot)) {
      eligibilityFail = 'slot is outside the allowed slot list';
    } else if (replaceableWarm || becameFree) {
      eligibilityFail = validateSlotForDispatch(wizardSlot, liveFleet.slots, {
        explicitSlot: true,
        targetBranch,
        releasableBranchHolderIds,
        requiredPrepareProfile,
        skipPrepare,
        allowWorking: replaceableWarm,
        ...capabilitySelection,
        ...modelNodeSelection,
      });
    } else if (activeWorkerFreshReuseAllowed(run.flowType)) {
      eligibilityFail = await verifyBranchAffinityNudgeStillEligible(
        wizardSlot,
        run.project,
        run.ticketOrPr,
        {
          familyId: run.familyId ?? null,
          lane: run.lane ?? null,
          variant: run.variant ?? null,
          allowedSlots: run.allowedSlots ?? null,
          targetBranch: targetBranch ?? null,
          requiredPrepareProfile,
          activeRunIds: activeRunIds(allRuns, runId),
          ...capabilitySelection,
        },
      );
    } else {
      eligibilityFail = 'slot is busy and not eligible for warm replacement';
    }
    // The active-worker check above is the nudge gate, which never prepares. A
    // fresh dispatch does, so refuse a repo that cannot prepare BEFORE the
    // teardown below kills the worker.
    eligibilityFail ??= wizardSlot ? slotRepoBlocker(wizardSlot, { skipPrepare }) : null;
    if (eligibilityFail) {
      throw new Error(`Fresh-reuse no longer valid: ${eligibilityFail}. Pick a slot again.`);
    }
    // Fresh-reuse launches a NEW worker after killing the prior one. The
    // pressure gate must pass before any claim or destructive teardown.
    if (wizardSlot) await assertEngineBoundSlotPressureAdmitted(runId, run, wizardSlot.machine);
    // Atomic fence BEFORE destroying the prior worker: reserve the handoff in
    // the same CAS that refuses foreign reservations. A read-then-teardown
    // check would let a nudge reserve in the gap and have its in-flight
    // delivery killed here. The ordinary claim below consumes the fence.
    const slotId = run.slotId;
    await whileDrainAdmits(runId, wizardSlot?.machine, generation, broadcastFn, async () => {
      await claimSelectedSlot(slotId, runId, generation, context, 'preparing', undefined, {
        ...(replaceableWarm || becameFree ? { reserveOnly: true } : { takeoverLiveOwner: true }),
      });
      await withRunSources(getRun(runId)!, () => prepareSlotForFreshReuse(slotId, runId));
      await claimSelectedSlot(slotId, runId, generation, context, 'preparing');
    });
    broadcastFn(Events.FLEET_UPDATED, { fleet: await loadFleetStatus() });
    return {
      inputs,
      outputs: {
        selectedSlot: run.slotId,
        selectionMethod: 'human-override',
        branch: wizardSlot?.branch ?? null,
        via: 'wizard-fresh-reuse',
        selectionReason: wizardSlot ? selectionReason(wizardSlot.machine) : undefined,
      },
    };
  }

  // Capture candidate list before selection (live branch check for accurate scoring)
  const [fleet, projectConfigList] = await Promise.all([
    loadFleetStatus(true),
    loadProjectConfigs(),
  ]);
  const projectConfigs = projectConfigsFromProjects(projectConfigList);
  const sourcePlans = await planRunSourceSlots(run, fleet.slots);
  capabilitySelection.capabilityCatalogs = await slotCapabilityCatalogs(
    fleet.slots
      .filter((slot) => slot.project === run.project && !slot.missingFromPool)
      .map((slot) => slot.slot),
    requiredCapabilities,
    sourcePlans,
  );
  const selectionOptions: SlotSelectionOptions = {
    ...capabilitySelection,
    priorQa: run.priorQa,
    ...modelNodeSelection,
    automaticLoads,
    pinnedSlotSelection: automaticLoadPinned,
    targetBranch,
    releasableBranchHolderIds,
    requiredPrepareProfile,
    skipPrepare,
    familyId: run.familyId,
    lane: run.lane,
    variant: run.variant,
    allowedSlots: run.allowedSlots,
    flowType: run.flowType, // runnerless candidates take the project flow default
    projectConfigs,
    parkPreservedSlotIds: parkPreserved,
    plans: sourcePlans,
  };
  const optionsFor = (slot: (typeof fleet.slots)[number]) =>
    slotSelectionOptionsFor(slot, selectionOptions);
  const scoreCandidate = (slot: (typeof fleet.slots)[number]): number => {
    const selected = optionsFor(slot);
    return selected ? slotScore(slot, selected.targetBranch ?? undefined, selected) : Infinity;
  };
  // `allowedSlots` narrows the pool to the dispatch UI's click-time filter, so FIND_SLOT
  // never lands the run on a machine the user just excluded via the global filter bar.
  const allowSet =
    run.allowedSlots && run.allowedSlots.length > 0 ? new Set(run.allowedSlots) : null;
  const projectSlots = fleet.slots.filter(
    (s) => s.project === run.project && (!allowSet || allowSet.has(s.slot)),
  );
  if (sourcePlans && projectSlots.length > 0 && projectSlots.every((slot) => !optionsFor(slot))) {
    const reasons = projectSlots.map((slot) => {
      const plan = sourcePlans.get(slot.slot);
      return `${slot.slot}: ${plan && 'refusal' in plan ? plan.refusal : 'source plan unavailable'}`;
    });
    throw new SourceAdmissionRefusal(
      `No complete source plan for eligible slots:\n${reasons.join('\n')}`,
    );
  }
  const { free: freeSlots, guarded: guardedFreeSlots } = splitGuardedFreeSlots(projectSlots);
  const refreshableSlots = freeSlots.filter(
    (slot) => !automaticSlotLoadBlocker(slot, selectionOptions),
  );
  if (refreshableSlots.length > 0) await refreshBranches(refreshableSlots, { force: true });
  const isEligibleFreeSlot = (slot: (typeof freeSlots)[number]) => {
    const selected = optionsFor(slot);
    return !!selected && !validateSlotForDispatch(slot, fleet.slots, selected);
  };
  const eligibleFreeSlots = freeSlots.filter(isEligibleFreeSlot);
  if (!run.slotId && eligibleFreeSlots.length === 0) {
    for (const slot of projectSlots) {
      if (!isCancelledSlotHolder(slot.currentRunId, runId)) continue;
      const available = {
        ...slot,
        lifecycle: 'ready' as const,
        phase: null,
        currentRunId: null,
        agent: 'idle' as const,
        // Cleanup may restore the repo. Its current verdict is checked after reclaim.
        repoBlocker: undefined,
      };
      const selected = optionsFor(available);
      if (!selected || validateSlotForDispatch(available, fleet.slots, selected)) continue;
      if (await reclaimCancelledSlotForSelection(slot.slot, runId)) {
        // Selection and source/pressure admission must use the post-cleanup fleet.
        return executeFindSlotStep(runId, getRun(runId) ?? run, generation, context);
      }
    }
  }
  const candidates = freeSlots.slice(0, 10).map((s) => ({
    slotId: s.slot,
    score: isEligibleFreeSlot(s) ? scoreCandidate(s) : -1,
    cdpLive: isCdpLive(s.health.cdp),
    ...(automaticLoads?.has(s.machine) ? { hostLoad: automaticLoads.get(s.machine) } : {}),
  }));

  // Affinity: for review-pr and pr-complete, prefer the held slot already on this branch
  if (!run.slotId && (run.flowType === 'review-pr' || run.flowType === 'pr-complete')) {
    const affinitySlot = findAffinitySlot(fleet.slots, run.project, run.ticketOrPr, {
      familyId: run.familyId,
      lane: run.lane,
      variant: run.variant ?? null,
      allowedSlots: run.allowedSlots ?? null,
      ...selectionOptions,
    });
    // A slot still under a prepare guard is not reused: prepare would refuse it.
    if (
      affinitySlot &&
      !activePrepareSlots.has(affinitySlot.slot) &&
      affinitySlotReusable(affinitySlot, eligibleFreeSlots, fleet.slots, selectionOptions)
    ) {
      console.log(
        `[run-engine] ${run.flowType} affinity: reusing slot ${affinitySlot.slot} (branch=${affinitySlot.branch})`,
      );
      // Held-slot affinity reuse still launches a fresh worker on the machine.
      await assertEngineBoundSlotPressureAdmitted(runId, run, affinitySlot.machine);
      const refused = await claimAffinitySlot(affinitySlot.slot, runId, generation, context);
      if (refused) inputs.affinityRefusal = { slotId: affinitySlot.slot, reason: refused };
      else {
        broadcastFn(Events.FLEET_UPDATED, { fleet: await loadFleetStatus() });
        return {
          inputs,
          outputs: {
            selectedSlot: affinitySlot.slot,
            selectionMethod: 'affinity',
            selectionReason: selectionReason(affinitySlot.machine),
            branch: affinitySlot.branch,
            candidateCount: freeSlots.length,
            candidates,
          },
        };
      }
    }

    // Headless branch-affinity nudge — entry points without a wizard (CI-watch chained
    // pr-complete after CI fail, CLI dispatch, gateway restart recovery) reach here. Look
    // for a busy slot already on this PR's branch; if found, surface a decision card so
    // the operator picks nudge / fresh / pick-different / abort. Wizard-driven runs
    // bypass this path because runCreate sets flags.nudgeReuse and FIND_SLOT short-circuits
    // at the top of the case. Production lane only — collect helper short-circuits on
    // comparison lane to preserve ADR-024 §7 scrub-between-siblings.
    if (run.lane !== 'comparison') {
      const automaticProjectSlots = projectSlots.filter(
        (slot) => !automaticSlotLoadBlocker(slot, selectionOptions),
      );
      const busyMatching = selectBranchAffinityRefreshSlots(automaticProjectSlots);
      if (busyMatching.length > 0) await refreshBranches(busyMatching, { force: true });
      const nudgeCandidates = await collectBranchAffinityNudgeCandidates(
        fleet.slots.filter((slot) => !automaticSlotLoadBlocker(slot, selectionOptions)),
        run.project,
        run.ticketOrPr,
        {
          familyId: run.familyId ?? null,
          lane: run.lane ?? null,
          variant: run.variant ?? null,
          allowedSlots: run.allowedSlots ?? null,
          // Same targetBranch the slotScore step uses — set when run.branch is the PR's
          // head branch, falsy on non-PR flows.
          targetBranch: targetBranch ?? null,
          requiredPrepareProfile,
          activeRunIds: activeRunIds(getAllRuns(), runId),
          plans: sourcePlans,
          ...capabilitySelection,
        },
      );
      if (nudgeCandidates.length > 0) {
        const top = nudgeCandidates[0];
        const prMatch = run.ticketOrPr.match(/#(\d+)$/);
        const prNumber = prMatch ? parseInt(prMatch[1], 10) : null;
        const desc = [
          `Slot **${top.slot.slot}** is already on **${top.slot.branch}** with an active ${top.slot.runner ?? 'worker'} session.`,
          top.ctxPct != null ? `Context: ${top.ctxPct}%.` : 'Context: unknown.',
          top.uncommittedCount > 0
            ? `WARNING: ${top.uncommittedCount} uncommitted file(s) — nudging will clobber nothing on disk but the worker may stomp them when it executes the new task.`
            : 'No uncommitted files.',
          top.riskFlags.length > 0 ? `Flags: ${top.riskFlags.join(', ')}.` : '',
        ]
          .filter(Boolean)
          .join('\n\n');

        const payload: import('@farmslot/protocol').BranchAffinityNudgePayload = {
          kind: 'branch_affinity_nudge',
          project: run.project,
          ticketOrPr: run.ticketOrPr,
          prNumber,
          candidate: {
            slotId: top.slot.slot,
            machine: top.slot.machine,
            branch: top.slot.branch,
            runner: top.slot.runner,
            model: top.slot.model,
            nudgeCount: top.nudgeCount,
            ctxPct: top.ctxPct,
            agentStatus: top.slot.agent,
            dispatchedAt: top.slot.dispatchedAt,
            currentRunId: top.slot.currentRunId ?? null,
            currentFlowType: top.slot.currentFlowType ?? null,
            uncommittedCount: top.uncommittedCount,
            uncommittedFiles: top.uncommittedFiles,
            prMatchKind: top.prMatchKind,
            canNudge: top.canNudge,
          },
          freeSlotCandidates: freeSlots.map((s) => ({
            slotId: s.slot,
            score: isEligibleFreeSlot(s) ? scoreCandidate(s) : -1,
            branch: s.branch || '',
            lifecycle: s.lifecycle,
            health: s.health,
            machine: s.machine,
          })),
          riskFlags: top.riskFlags,
        };

        // Per-runner action gating: only emit the 'nudge' action when the slot's runner
        // supports tmux send-keys. For codex / opencode slots the row still surfaces (the
        // operator wants to see "this slot is on the PR's branch") but Fresh becomes the
        // primary action since Nudge would silently fail.
        const actions: Array<{
          id: string;
          label: string;
          style: 'primary' | 'secondary' | 'danger';
        }> = [];
        if (top.canNudge) {
          actions.push({
            id: 'nudge',
            label: 'Nudge worker (reuse session)',
            style: 'primary',
          });
          actions.push({ id: 'fresh', label: 'Kill & dispatch fresh', style: 'secondary' });
        } else {
          actions.push({ id: 'fresh', label: 'Kill & dispatch fresh', style: 'primary' });
        }
        actions.push({ id: 'pick', label: 'Pick different free slot', style: 'secondary' });
        actions.push({ id: 'abort', label: 'Abort', style: 'danger' });

        const actionId = await createEngineDecision(
          runId,
          'branch_affinity_nudge',
          desc,
          actions,
          payload,
          { canReplay: (prior) => canReplayBranchAffinityDecision(prior, payload) },
        );

        if (actionId === 'abort') throw new Error('Aborted: branch-affinity nudge declined');
        // Nudge and fresh take over the busy slot: ask about its app before any takeover step.
        if (actionId === 'nudge' || actionId === 'fresh')
          await confirmAppBinding(run, top.slot.slot, createEngineDecision);
        if (actionId === 'nudge') {
          // Same nudge gating as the wizard shortcut above.
          await assertEngineBoundSlotPressureAdmitted(runId, run, top.slot.machine);
          setRunFlags(runId, { nudgeReuse: true, skipPrepare: true });
          if (run.sourcePlan)
            await refreshRunSourcePlan(runId, {
              nodeId: top.slot.machine,
              slotId: top.slot.slot,
              requestedSlotId: top.slot.slot,
            });
          updateRun(runId, { slotId: top.slot.slot });
          // Use phase='working', agent='working' (NOT the default agent='idle') because the
          // slot is being reassigned to a live, mid-task worker. The next DISPATCH step
          // routes through nudgeDispatch, whose preflight re-runs collectBranchAffinityNudgeCandidates
          // and requires `slot.agent === 'working'` — flipping to idle here would make every
          // decision-card nudge fail its own eligibility recheck. The wizard-shortcut path
          // doesn't markSlotBusy at all (slot already has agent=working from the prior run);
          // this branch needs the same preservation.
          await claimSelectedSlot(top.slot.slot, runId, generation, context, 'working', 'working', {
            takeoverLiveOwner: true,
          });
          broadcastFn(Events.FLEET_UPDATED, { fleet: await loadFleetStatus() });
          return {
            inputs,
            outputs: {
              selectedSlot: top.slot.slot,
              selectionMethod: 'nudge',
              branch: top.slot.branch,
              candidateCount: freeSlots.length,
              candidates,
              via: 'decision-card',
            },
          };
        }
        if (actionId === 'fresh') {
          if (run.sourcePlan)
            await refreshRunSourcePlan(runId, {
              nodeId: top.slot.machine,
              slotId: top.slot.slot,
              requestedSlotId: top.slot.slot,
            });
          // Fresh dispatch prepares the slot: refuse a repo that cannot, before
          // the teardown below kills the worker.
          const freshBlocker =
            slotModelNodeBlocker(top.slot, modelNodeSelection) ??
            slotRepoBlocker(top.slot, { skipPrepare });
          if (freshBlocker) {
            throw new Error(`Kill & dispatch fresh refused on ${top.slot.slot}: ${freshBlocker}`);
          }
          // The decision-card 'fresh' branch binds the busy slot AND must hard-kill the
          // prior worker BEFORE PREPARE runs — otherwise PREPARE's git reset / checkout /
          // dependency install would race against a still-writing worker in the same
          // worktree and corrupt slot state. prepareSlotForFreshReuse handles
          // terminalize-prior-run + kill-worker-on-slot in the right order.
          // Fresh dispatch on the slot: pressure gate before claim/teardown.
          await assertEngineBoundSlotPressureAdmitted(runId, run, top.slot.machine);
          const slotId = top.slot.slot;
          // A drain covering the slot's machine holds the claim and teardown, not the card.
          await whileDrainAdmits(runId, top.slot.machine, generation, broadcastFn, async () => {
            // Atomic fence BEFORE destroying the prior worker, as in the wizard shortcut.
            await claimSelectedSlot(slotId, runId, generation, context, 'preparing', undefined, {
              takeoverLiveOwner: true,
            });
            // Bind the slot BEFORE the destructive teardown: if preparation throws, failure
            // cleanup locates the slot via run.slotId and clears the fence's reservation.
            updateRun(runId, { slotId });
            await withRunSources(getRun(runId)!, () => prepareSlotForFreshReuse(slotId, runId));
            await claimSelectedSlot(slotId, runId, generation, context, 'preparing');
          });
          broadcastFn(Events.FLEET_UPDATED, { fleet: await loadFleetStatus() });
          return {
            inputs,
            outputs: {
              selectedSlot: top.slot.slot,
              selectionMethod: 'human-override',
              branch: top.slot.branch,
              candidateCount: freeSlots.length,
              candidates,
            },
          };
        }
        // 'pick' — the decision card lets the operator pick a specific free slot inline
        // (selectionData.slotId), or decline by leaving it empty. With an explicit slot,
        // bind it directly with selectionMethod=human-override; without one, fall through
        // to the existing slot-picker / scoring flow below so the engine still dispatches
        // without re-asking.
        if (actionId === 'pick') {
          const resolvedDecision = findLatestResolvedDecision(
            getRun(runId)!.decisions,
            'branch_affinity_nudge',
          );
          const pickedSlotId =
            (resolvedDecision?.selectionData?.slotId as string | undefined) ?? null;
          if (pickedSlotId) {
            // selectionData is operator-supplied and unconstrained: now that
            // claims create missing status rows, a typo'd or forged slot id
            // would allocate a ghost row — and a ghost/disabled/foreign-
            // project row must not be claimable either. Re-probe the fleet so
            // the check sees live lifecycle/branch state, then run the full
            // dispatch validation (branch ownership, companion resources).
            const freshFleet = await loadFleetStatus(true);
            const picked = freshFleet.slots.find((s) => s.slot === pickedSlotId);
            const ineligible = pickedSlotIneligibility(picked, run.project);
            if (ineligible || !picked) {
              throw new Error(
                `Picked slot '${pickedSlotId}' is not eligible (${ineligible ?? 'not in the fleet'}); pick a slot again`,
              );
            }
            assertAllowedSlotSelection(run, pickedSlotId);
            run = updateRun(runId, { requestedSlotId: pickedSlotId });
            await confirmAppBinding(run, pickedSlotId, createEngineDecision, true);
            if (run.sourcePlan)
              await refreshRunSourcePlan(runId, {
                nodeId: picked.machine,
                slotId: pickedSlotId,
                requestedSlotId: pickedSlotId,
              });
            const selected = optionsFor(picked);
            if (!selected)
              throw new SourceAdmissionRefusal('Picked slot has no usable source plan');
            const err = validateSlotForDispatch(picked, freshFleet.slots, {
              explicitSlot: true,
              ...selected,
              automaticLoads: undefined,
            });
            if (err) throw new Error(`Selected slot ${pickedSlotId}: ${err}`);
            // A human pick is not a pressure override. The same admission gate
            // as every other fresh binding, before updateRun/claim.
            await assertEngineBoundSlotPressureAdmitted(runId, run, picked.machine);
            updateRun(runId, { slotId: pickedSlotId });
            await claimSelectedSlot(pickedSlotId, runId, generation, context, 'preparing');
            broadcastFn(Events.FLEET_UPDATED, { fleet: await loadFleetStatus() });
            return {
              inputs,
              outputs: {
                selectedSlot: pickedSlotId,
                selectionMethod: 'human-override',
                candidateCount: freeSlots.length,
                candidates,
              },
            };
          }
        }
      }
    }
  }

  const loadBlockedSlots = freeSlots.filter((slot) => {
    const selected = optionsFor(slot);
    return selected && automaticSlotLoadWait(slot, fleet.slots, selected);
  });
  if (!run.slotId && eligibleFreeSlots.length === 0 && loadBlockedSlots.length > 0) {
    const reason = `Waiting for node load: ${[...new Set(loadBlockedSlots.map((slot) => automaticSlotLoadBlocker(slot, selectionOptions)))].join(' ')}`;
    return { inputs, hostLoadWait: { reason, slotId: loadBlockedSlots[0]!.slot } };
  }

  let reusableSlotId: string | undefined;
  const localWorkSlots = new Set<string>();
  const reuseReasons: Record<string, string> = {};
  if (!run.slotId && !skipPrepare) {
    // A clean candidate needs no recovery, so read them all at once and take the best clean one.
    // Recovering dirty candidates one by one held dispatch for minutes (F322); that stays the
    // fallback when no candidate is clean.
    const { cleanIdleSlot } = await import('../run-lifecycle/safe-idle-slot.js');
    const clean = await Promise.all(eligibleFreeSlots.map((slot) => cleanIdleSlot(slot.slot)));
    reusableSlotId = findBestSlot(
      eligibleFreeSlots.filter((_slot, index) => clean[index]),
      run.project,
      selectionOptions,
    )?.slot;
    let remaining = reusableSlotId ? [] : [...eligibleFreeSlots];
    while (remaining.length) {
      const candidate = findBestSlot(remaining, run.project, selectionOptions);
      if (!candidate) break;
      remaining = remaining.filter((slot) => slot.slot !== candidate.slot);
      if (runSupersededSince(getRun(runId), generation))
        throw runChangedError(runId, candidate.slot);
      // Safe reuse may release or reset the candidate: ask about its app first.
      await confirmAppBinding(run, candidate.slot, createEngineDecision);
      const before = await readSlotRow(candidate.slot);
      const recover = async () =>
        (await import('../run-lifecycle/safe-idle-slot.js')).reuseSafeIdleSlot(
          candidate.slot,
          broadcastFn,
        );
      const plan = sourcePlans?.get(candidate.slot);
      const outcome =
        plan && 'params' in plan
          ? await withProjectSources(plan.sources, recover)
          : await withRunSources(run, recover);
      if (runSupersededSince(getRun(runId), generation))
        throw runChangedError(runId, candidate.slot);
      if (outcome.kind === 'ready') {
        reusableSlotId = candidate.slot;
        break;
      }
      // A recovery or claim that took it after the guard filter ends by itself: select again.
      if (slotChangedUnderAttempt(candidate.slot, before, await readSlotRow(candidate.slot)))
        throw slotClaimRefusedError(candidate.slot, 'the slot changed during safe reuse', true);
      if (outcome.kind === 'local-work') localWorkSlots.add(candidate.slot);
      reuseReasons[candidate.slot] = outcome.reason;
      inputs.reclaimFailures = { ...reuseReasons };
      updateRunStep(runId, 'find-slot', { inputs });
      await persistRunNow(getRun(runId)!, 'find-slot safe reuse reasons');
    }
    if (!reusableSlotId && eligibleFreeSlots.length > localWorkSlots.size)
      throw new Error(
        `No safely reusable slot: ${Object.entries(reuseReasons)
          .map(([slot, reason]) => `${slot}: ${reason}`)
          .join('; ')}`,
      );
  }

  // Scores rank safe work; they never authorize discarding local work.
  if (
    !run.slotId &&
    !reusableSlotId &&
    (eligibleFreeSlots.length === 0 ||
      (!skipPrepare
        ? localWorkSlots.size === eligibleFreeSlots.length
        : eligibleFreeSlots.every((s) => isDispatchScoreStale(scoreCandidate(s)))))
  ) {
    const freeSlotsMissingCompanionResource =
      freeSlots.length > 0 &&
      prepareProfileNeedsCompanionResource(requiredPrepareProfile) &&
      freeSlots.every((s) => companionResourceBlocker(s, requiredPrepareProfile));
    const reason =
      freeSlots.length === 0
        ? 'no_free_slots'
        : eligibleFreeSlots.length === 0 && freeSlotsMissingCompanionResource
          ? 'missing_required_resources'
          : 'all_stale';
    const pickerSlots: typeof projectSlots = [];
    const pickerActiveOwners = activeRunIds(getAllRuns(), runId);
    for (const slot of projectSlots) {
      const selected = optionsFor(slot);
      if (
        (reuseReasons[slot.slot] !== undefined && !localWorkSlots.has(slot.slot)) ||
        !isFreeSlot(slot) ||
        pickedSlotIneligibility(slot, run.project) ||
        !selected ||
        // The operator's pick is a pin: placement policy (CPU idle, physical devices)
        // does not hide a choice; attachment, capability and ownership checks still do.
        validateSlotForDispatch(slot, fleet.slots, {
          ...selected,
          automaticLoads: undefined,
          pinnedSlotSelection: true,
        })
      )
        continue;
      // Match the claim fences against the live row before offering the choice.
      const row = await readSlotRow(slot.slot);
      if (!row) continue;
      const lifecycle =
        row.phase === undefined
          ? mapLifecycleAndPhase(
              typeof row.lifecycle === 'string' ? row.lifecycle : undefined,
              typeof row.mode === 'string' ? row.mode : undefined,
            ).lifecycle
          : (row.lifecycle ?? 'ready');
      if (
        lifecycle !== 'ready' ||
        row.agent === 'working' ||
        slotClaimBlocker(row, runId, getRun) ||
        (typeof row.current_run_id === 'string' && pickerActiveOwners.has(row.current_run_id)) ||
        // A slot under a prepare guard is not offered; the picker resumes when the guard clears.
        activePrepareSlots.has(slot.slot)
      )
        continue;
      pickerSlots.push(slot);
    }
    const allProjectSlots = pickerSlots.map((s) => ({
      slotId: s.slot,
      score: scoreCandidate(s),
      branch: s.branch || '',
      lifecycle: s.lifecycle,
      health: s.health,
      machine: s.machine,
    }));

    const desc =
      reason === 'no_free_slots'
        ? `No eligible free slots for **${run.project}**.${
            guardedFreeSlots.length
              ? ` ${guardedFreeSlots.join(', ')} read${guardedFreeSlots.length === 1 ? 's' : ''} free but ${guardedFreeSlots.length === 1 ? 'is' : 'are'} still preparing or being serviced.`
              : ''
          } Selection resumes automatically when an allowed slot is ready.`
        : reason === 'missing_required_resources'
          ? `No free slots for **${run.project}** have the isolated simulator resources required by **${requiredPrepareProfile}**. Selection resumes automatically when an allowed resource slot is ready.`
          : !skipPrepare
            ? `All ${localWorkSlots.size} eligible free slot(s) hold dirty or unpushed work. Preserve or explicitly release that work before dispatch.\n${Object.entries(
                reuseReasons,
              )
                .map(([slot, detail]) => `${slot}: ${detail}`)
                .join('\n')}`
            : `All ${freeSlots.length} free slot(s) have stale branches (score >= ${SLOT_STALE_BRANCH_SCORE_PENALTY}). Pick one to reset or use as-is.`;

    const slotPickerPayload: import('@farmslot/protocol').SlotPickerPayload = {
      kind: 'slot_picker',
      project: run.project,
      candidates: allProjectSlots,
      reason,
    };

    let currentSelectionPolicy = projectConfigs[run.project];
    const availability = (snapshot: FleetStatus) =>
      canonicalResourceJson({
        policy: currentSelectionPolicy,
        slots: snapshot.slots
          .filter(
            (slot) =>
              slot.project === run.project &&
              (!allowSet || allowSet.has(slot.slot)) &&
              isFreeSlot(slot),
          )
          .map((slot) => ({
            slot: slot.slot,
            // A free slot under a prepare guard is skipped; its guard clearing is a change.
            preparing: activePrepareSlots.has(slot.slot),
            machine: slot.machine,
            enabled: slot.enabled,
            dispatchable: slot.dispatchable,
            missingFromPool: slot.missingFromPool,
            resources: slot.resources,
            repo: slot.repo,
            linkedWorktree: slot.linkedWorktree,
            repoBlocker: slot.repoBlocker,
            configError: slot.configError,
            workspaceError: slot.workspaceError,
            headSha: slot.headSha,
            phase: slot.phase,
            currentRunId: slot.currentRunId,
            cleanupRunId: slot.cleanupRunId,
            handoffRunId: slot.handoffRunId,
            branch: slot.branch,
            health: slot.health,
            workspace: slot.workspace
              ? {
                  headSha: slot.workspace.headSha,
                  dirtyFingerprint: slot.workspace.dirtyFingerprint,
                  dirtyCount: slot.workspace.dirtyCount,
                  publication: slot.workspace.publication,
                  remoteDefaultSha: slot.workspace.remoteDefaultSha,
                  epoch: slot.workspace.epoch,
                  recoveryId: slot.workspace.recoveryId,
                }
              : undefined,
          }))
          .sort((a, b) => a.slot.localeCompare(b.slot)),
      });
    // A resource change retries the existing selector; it never turns an automatic choice
    // into an operator pin or skips the source, pressure, safe-reuse and claim guards.
    const actionId = await awaitAsQueueTime(runId, 'find-slot', () =>
      waitForSlotPickerChange(
        runId,
        generation,
        new Set(projectSlots.map((slot) => slot.slot)),
        availability(fleet),
        async (reloadSelectionPolicy) => {
          const [snapshot, policies] = await Promise.all([
            readSlotPickerFleet(),
            reloadSelectionPolicy ? readSlotPickerPolicies() : undefined,
          ]);
          if (policies) currentSelectionPolicy = policies[run.project];
          return availability(snapshot);
        },
        (onWaiting) =>
          createEngineDecision(
            runId,
            'no_suitable_slot',
            desc,
            [
              { id: 'pick', label: 'Use Selected Slot', style: 'primary' },
              { id: 'retry', label: 'Retry Selection', style: 'secondary' },
              { id: 'abort', label: 'Abort Run', style: 'danger' },
            ],
            slotPickerPayload,
            { canReplay: (decision) => decision.resolvedAction === 'pick', onWaiting, generation },
          ),
      ),
    );
    if (actionId === 'retry') return { inputs, slotAvailabilityChanged: true };

    if (actionId === 'abort') throw new Error('Aborted: no suitable slot');

    // User picked a slot via selectionData
    const resolvedDecision = [...getRun(runId)!.decisions]
      .reverse()
      .find(
        (d) => d.type === 'engine_no_suitable_slot' && d.resolvedAt && d.resolvedAction === 'pick',
      );
    const pickedSlotId = (resolvedDecision?.selectionData?.slotId as string) || null;
    if (!pickedSlotId) throw new Error('No slot selected');
    // Same unconstrained-selectionData exposure as the decision-card 'pick'
    // branch above: the picked id must be an eligible live pool member, and it
    // must pass full dispatch validation against a fresh fleet probe.
    {
      const freshFleet = await loadFleetStatus(true);
      const picked = freshFleet.slots.find((s) => s.slot === pickedSlotId);
      const ineligible = pickedSlotIneligibility(picked, run.project);
      if (ineligible || !picked) {
        throw new Error(
          `Picked slot '${pickedSlotId}' is not eligible (${ineligible ?? 'not in the fleet'}); pick a slot again`,
        );
      }
      assertAllowedSlotSelection(run, pickedSlotId);
      run = updateRun(runId, { requestedSlotId: pickedSlotId });
      await confirmAppBinding(run, pickedSlotId, createEngineDecision, true);
      if (run.sourcePlan)
        await refreshRunSourcePlan(runId, {
          nodeId: picked.machine,
          slotId: pickedSlotId,
          requestedSlotId: pickedSlotId,
        });
      const selected = optionsFor(picked);
      if (!selected) throw new SourceAdmissionRefusal('Picked slot has no usable source plan');
      const pickedSlotError = validateSlotForDispatch(picked, freshFleet.slots, {
        explicitSlot: true,
        ...selected,
        automaticLoads: undefined,
      });
      if (pickedSlotError) throw new Error(`Selected slot ${pickedSlotId}: ${pickedSlotError}`);
      // "Use Selected Slot" is not a pressure override. The same admission gate
      // as every other fresh binding, before updateRun/claim/reset.
      await assertEngineBoundSlotPressureAdmitted(runId, run, picked.machine);
    }

    // Claim BEFORE any destructive reset: the claim CAS refuses live-owned,
    // reserved, and mid-release slots and THROWS, so forged or stale
    // selectionData with resetBranch can never hard-reset a repo an active
    // owner's worker is still writing in — and the claim's 'preparing' fence
    // keeps rivals out for the duration of the reset below.
    updateRun(runId, { slotId: pickedSlotId });
    await claimSelectedSlot(pickedSlotId, runId, generation, context, 'preparing');

    // If user requested reset, do it behind the claim fence
    if (resolvedDecision?.selectionData?.resetBranch) {
      await withRunSources(getRun(runId)!, async () => {
        const vars = await loadSlotVars(pickedSlotId);
        // Entry guard mirroring the other destructive-op call sites — never reset
        // the gateway's own operator root (resetSlotRepoToIdle also backstops this).
        await assertSlotNotOperatorRoot(vars, SLOT_DESTRUCTIVE_OPS.idleReset);
        let projectVars;
        let projectJson = {};
        try {
          projectVars = await loadProjectVars(vars.projectName);
          projectJson = projectVars.projectJson;
        } catch (error) {
          if (getRun(runId)?.sourceProvenance) throw error;
          /* Legacy slots without project configuration retain the existing default. */
        }
        const defaultBranch = getProjectField(projectJson, 'default_branch') || DEFAULT_BRANCH;
        const idleReset = await resetSlotRepoToIdle(vars, projectJson, projectVars, defaultBranch);
        console.log(
          `[run-engine] reset ${pickedSlotId}: ${slotIdleResetStepDetail(idleReset, defaultBranch)}`,
        );
      });
    }

    broadcastFn(Events.FLEET_UPDATED, { fleet: await loadFleetStatus() });
    return {
      inputs,
      outputs: {
        selectedSlot: pickedSlotId,
        selectionMethod: 'human-override',
        candidateCount: freeSlots.length,
        candidates,
        resetBranch: !!resolvedDecision?.selectionData?.resetBranch,
      },
    };
  }

  let result: DispatchPreviewResult;
  try {
    result = await previewWhenSlotClaimable(
      runId,
      generation,
      run.slotId || reusableSlotId,
      () =>
        dispatchPreview(
          {
            ...buildDispatchPreviewParamsForRun(run),
            // The preview's node check needs the model the run names.
            ...runExplicitRunnerModel(run),
            // A lower-load unsafe candidate must not win again after another was recovered.
            ...(reusableSlotId ? { allowedSlots: [reusableSlotId] } : {}),
            targetBranch,
            ...(skipPrepare ? { skipPrepare } : {}),
          },
          // Delayed engine preview: the audit principal was resolved and persisted
          // at run.create; never re-derive it from ambient context here.
          {
            ...(run.pressureOverride
              ? { overridePrincipalId: run.pressureOverride.principalId }
              : {}),
            includeProfileFit: false,
            priorQa: run.priorQa,
            candidateTemplate: run.engineState?.evalExperiment?.candidateTemplate,
            automaticLoadPinned,
            sourcePlans,
            ...capabilitySelection,
          },
        ),
      // Only a pin waits for the previous run's cleanup, by the conflict loop's notion of one: a
      // queue pick inside a wider allowlist selects again instead.
      { waitForCleanupHold: claimConflictPinned(run, automaticLoadPinned) },
    );
  } catch (error) {
    if (!run.slotId && error instanceof AutomaticSlotLoadWaitError)
      return { inputs, hostLoadWait: error.wait };
    throw error;
  }
  // Automatic selection already excluded pressure-rejected machines; a
  // rejection here means an explicit slot (or a pinned affinity slot) sits on
  // a rejected machine and no valid current override was supplied. Fail the
  // run with the backend decision. Never launch on rejected evidence.
  if (result.pressureAdmission?.outcome === 'rejected') {
    throw new PressureAdmissionRejectedError(result.pressureAdmission);
  }
  // Same-machine generation can rotate while still admitted; refresh the
  // stored identity. A machine change is still PRESSURE_PREVIEW_STALE.
  // DISPATCH still rejects an unconsumed stale ref when FIND_SLOT was skipped.
  const clientAdmissionRef = run.pressureAdmissionRef;
  const refreshedPreviewRef = refreshedAdmissionRefForAdmittedPreview(
    clientAdmissionRef,
    result.pressureAdmission,
  );
  if (refreshedPreviewRef) {
    console.warn(
      `[run-engine] pressure preview generation moved (${clientAdmissionRef?.pressureGeneration} -> ${refreshedPreviewRef.pressureGeneration}) on ${refreshedPreviewRef.machine}; still admitted, launching`,
    );
    updateRun(runId, { pressureAdmissionRef: refreshedPreviewRef });
  } else if (
    clientAdmissionRef &&
    result.pressureAdmission?.outcome === 'admitted' &&
    result.pressureAdmission.state !== 'override' &&
    result.pressureAdmission.state !== 'disabled' &&
    (clientAdmissionRef.machine !== result.pressureAdmission.machine ||
      clientAdmissionRef.pressureGeneration !== result.pressureAdmission.evidence.generation)
  ) {
    throw new PressureAdmissionRejectedError({
      outcome: 'rejected',
      machine: result.pressureAdmission.machine,
      state: 'stale',
      code: 'PRESSURE_PREVIEW_STALE',
      reason: `Dispatch was previewed against pressure generation ${clientAdmissionRef.pressureGeneration} on ${clientAdmissionRef.machine}, but ${result.pressureAdmission.machine} is now at ${result.pressureAdmission.evidence.generation ?? 'none'}; refresh the preview and dispatch against the fresh decision.`,
      causes: [],
      evidence: result.pressureAdmission.evidence,
      overridable: false,
    });
  }
  // Common scored/explicit path: the validated client preview identity is
  // consumed HERE, before the slot bind/claim, so a long PREPARE cannot turn
  // a green-to-green generation move into a launch-time failure.
  await consumeRunPressureAdmissionRef(runId, getRun(runId) ?? run);
  const slotId = result.preview.slotId;
  if (!slotId) throw new Error('Workspace review must use its workspace allocation path');
  // Mark slot as claimed by this run
  await claimSelectedSlot(slotId, runId, generation, context, 'preparing');
  run = getRun(runId)!;
  // Stamp the slot's persistent runner/model fields now so the UI's slot
  // card surfaces the upcoming worker as soon as the bind happens.
  // Without this, the slot retains the previous run's runner/model until
  // DISPATCH (buildSlotClaimStatus, methods/dispatch.ts) overwrites them
  // — so operators see e.g. "cursor/cursor-grok-4.6-high-fast" while a claude/opus run
  // is preparing on the slot. dispatchExecute will overwrite with its
  // final resolved values once the worker launches.
  const previewRunner = result.preview.runner;
  const previewModel = result.preview.model;
  if (previewRunner || previewModel) {
    await updateSlotStatus(slotId, {
      ...(previewRunner ? { runner: previewRunner } : {}),
      ...(previewModel && previewModel !== 'unknown' ? { model: previewModel } : {}),
    });
  }
  broadcastFn(Events.FLEET_UPDATED, { fleet: await loadFleetStatus() });

  // Determine selection method (use inputs.requestedSlotId, not run.slotId which was mutated by updateRun)
  const selectionMethod = determineSelectionMethodForRun(
    run,
    inputs.requestedSlotId as string | undefined,
    projectSlots,
    slotId,
  );

  // User's model/runner selection takes priority over slot/project defaults.
  // If the operator picked a runner but left model unset/unknown, resolve
  // through that runner's registry default instead of borrowing the slot's
  // runner/model (for Cursor this must be the Cursor default, not Claude's opus).
  //
  // Aside on grade.modelRecommendation: the dispatch wizard sends a default
  // `model` on every run.create (the displayed pill value), so by the time
  // we reach here metrics.model is already populated and `gradeTicket`'s
  // `if (!current.metrics.model)` guard at the GRADE step is a no-op in
  // practice — this predates the FIND_SLOT/GRADE reorder. Surfacing
  // grade.modelRecommendation in the UI without overriding an operator's
  // explicit pin needs a separate "model touched" track on the wizard +
  // run record; that's deferred outside this PR's collision-UX scope.
  const { runner: resolvedRunner, model: resolvedModel } = resolveRunDispatchRunnerModel(
    run,
    result.preview,
  );
  const metricsUpdate = {
    ...getRun(runId)!.metrics,
    runner: resolvedRunner,
    model: resolvedModel,
  };
  // If the run was created without an explicit runner or tier, safetyTier
  // is still undefined — pin it to the resolved runner's default now so
  // dispatch and chained runs see a concrete posture.
  const tierUpdate =
    run.safetyTier === undefined ? { safetyTier: runnerDefaultSafetyTier(resolvedRunner) } : {};
  const harnessProfileUpdate =
    !run.harnessProfile || run.harnessProfile.runner !== resolvedRunner
      ? { harnessProfile: resolveHarnessProfile(resolvedRunner) }
      : {};
  updateRun(runId, { metrics: metricsUpdate, ...tierUpdate, ...harnessProfileUpdate });

  return {
    inputs,
    outputs: {
      selectedSlot: slotId,
      runner: resolvedRunner,
      model: resolvedModel,
      selectionMethod,
      selectionReason: result.pressureAdmission
        ? automaticSlotLoads(
            new Map([[result.pressureAdmission.machine, result.pressureAdmission]]),
            undefined,
            automaticLoadPinned,
          ).get(result.pressureAdmission.machine)?.reason
        : selectionReason(fleet.slots.find((slot) => slot.slot === slotId)!.machine),
      candidateCount: freeSlots.length,
      candidates,
    },
  };
}
