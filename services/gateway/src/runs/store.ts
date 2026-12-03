// run-store.ts — In-memory Run cache + JSON file persistence
// Each run persisted as .runs/{id}.json
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import {
  type AgentContext,
  type AgentContextStatus,
  agentContextStatusFromRunStatus,
  agentContextTaskFile,
  agentRoleLabel,
  closeStepWait,
  contextIdFor,
  DEFAULT_DEV_INTERACTIVE_PROFILE,
  FLOW_STEPS,
  type FlowType,
  isCompletionPrerequisiteFailure,
  isReviewMode,
  isReviewValidationDepth,
  isSettledBlockedRun,
  isTerminalRunStatus,
  isValidDomainName,
  nativeWorkerBindingIsHeld,
  normalizeCiActionId,
  normalizeFlowType,
  normalizeRunTags,
  type ParkedRunCommits,
  parseGitHubPullUrl,
  parseNativeProfileReference,
  pipelineStepsForRun,
  primaryRoleForFlow,
  prNumberFromRunInput,
  RECORDED_EVIDENCE_RUN_CONTRACT_VERSION,
  type Run,
  type RunArtifactBundleRef,
  type RunCreateParams,
  type RunDecision,
  type RunLane,
  runListPage,
  type RunStatus,
  type RunStep,
  type RunStepStatus,
  signalFileForTask,
  taskTitleText,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { parseReviewRequestContext, resolveReviewMode } from '@farmslot/review-dispatch';
import {
  appendDecisionHistoryFile,
  decisionHistoryFile,
  mergeDecisionHistoryFile,
  parseRunRecordFile,
  readDecisionHistoryFile,
} from '@farmslot/run-bundle';
import { planRunSources } from '@farmslot/slot-config';

import { assertNoAutomatedPRConflict, assertPRRunActivation } from '../backlog/pr-admission.js';
import { projectTaskRoots } from '../core/config.js';
import { redactStepOutputCommands } from '../core/credential-redaction.js';
import { isGatewayTestProcess, isolatedTestPath } from '../core/isolated-test-path.js';
import { readSlotField } from '../core/state.js';
import {
  assertGatewayStorageAvailable,
  assertStorageVolumePresent,
} from '../core/storage-volume.js';
import { isValidSafetyTier } from '../fleet/state.js';
import { invalidateLiveRecipeContextMemo } from '../live-recipe/context.js';
import { invalidateRecipeRunGroupCache } from '../methods/filesystem.js';
import { normalizeStartRefRequest } from '../projects/start-ref-policy.js';
import { assertCurrentReviewConfiguration } from '../quality/review-config.js';
import { captureRunResources, publishRunResources } from '../resources/run-changes.js';
import { comparisonReviewContext } from '../review/comparison-context.js';
import { reviewPRIdentity } from '../review/pr-identity.js';
import {
  assertReviewWorkspaceAdmissionOpen,
  hasReviewWorkspaceRetirement,
  noteReviewWorkspaceRetirement,
  runNeedsExecutionStorage,
} from '../review-workspaces/storage-use.js';
import {
  assertRunNotArchiving,
  beginRunArchive,
  endRunArchive,
} from '../run-lifecycle/archive-fence.js';
import { withRunTransition } from '../run-lifecycle/transition-coordinator.js';
import {
  assertRunnerTransport,
  assertSupportedRunnerSpelling,
  getRunnerDefinition,
  normalizeRunner,
  resolveHarnessProfile,
  resolveRequestedHarnessProfile,
  runnerDefaultModel,
  runnerDefaultSafetyTier,
} from '../runners/registry.js';
import { registerContextSessionUsage } from '../runtime/agent-session-rows.js';
import {
  inheritableParentOwner,
  resolveNativeWorkerOwner,
  resolveReviewWorkspaceOwner,
} from '../security/native-worker-owner.js';
import { currentSessionOriginator } from '../security/work-originator.js';
import { captureRunCreationRequest } from '../sources/creation-request.js';

import { emitAnalyticsForTerminalRun } from './analytics.js';
import { noteCostAccountingWrite, noteCostReadyIndex } from './cost-accounting-revision.js';
import { forgetRunListRow } from './list-version.js';
import { isLeakedGatewayTestFixture, isLeakedGatewayTestRun } from './test-run-leak.js';

// ADR-023 shipped 2026-04-20. Runs persisted before this date have no
// safetyTier field and were executed under the pre-refactor hardcoded
// --dangerously-* posture. Load-time backfill preserves that posture so
// relaunch paths (review, ci-monitor) don't silently demote legacy
// runs to `sandboxed` and stall on approval prompts after an upgrade.
export const SAFETY_TIER_EPOCH_ISO = '2026-04-20T00:00:00Z';
const SAFETY_TIER_EPOCH = Date.parse(SAFETY_TIER_EPOCH_ISO);

/**
 * Returns the backfilled safety tier for a legacy run, or null if no
 * backfill applies. Pure helper — a run is "legacy" when it was created
 * before ADR-023 shipped AND has no safetyTier persisted. Post-epoch runs
 * may legitimately have `safetyTier: undefined` while in flight (FIND_SLOT
 * pins it later), so they are left alone.
 */
export function backfillLegacySafetyTier(
  run: Pick<Run, 'safetyTier' | 'createdAt'>,
): 'dangerous' | null {
  if (run.safetyTier !== undefined) return null;
  const createdAtMs = Date.parse(run.createdAt ?? '');
  if (!Number.isFinite(createdAtMs)) return null;
  if (createdAtMs >= SAFETY_TIER_EPOCH) return null;
  return 'dangerous';
}

export { isGatewayTestProcess as shouldUseIsolatedRunsDir } from '../core/isolated-test-path.js';

// Test isolation: when running under `node --test` or the repo's common
// `yarn exec tsx .../*.test.ts` command shape, redirect runsDirectory() to a
// per-process temp dir so test fixtures cannot pollute the real .runs/.
// Manual override via FARMSLOT_RUNS_DIR for cases where you want a custom
// path (CI fixtures, integration harnesses, etc.).
function resolveRunsDir(): string {
  const paths = currentFarmPaths('gateway');
  if (
    paths.layout === 'legacy' &&
    !paths.envOverrides.includes('FARMSLOT_RUNS_DIR') &&
    isGatewayTestProcess(process.env, process.argv)
  ) {
    return isolatedTestPath('farmslot-test-runs');
  }
  return paths.state.runs;
}
function quarantineDirectory(): string {
  return path.join(runsDirectory(), 'quarantine');
}
function isProductionRunsDir(): boolean {
  return (
    runsDirectory() ===
    currentFarmPaths('gateway', { ...process.env, FARMSLOT_RUNS_DIR: undefined }).state.runs
  );
}
const runs = new Map<string, Run>();
const correlationRunIds = new Set<string>();
const nativeSlotRunIds = new Map<string, Set<string>>();
const nativeSlotByRunId = new Map<string, string>();

function isCorrelationCandidate(run: Run): boolean {
  return (
    !isTerminalRunStatus(run.status) ||
    Boolean(run.reviewWorkspace && !run.reviewWorkspace.cleanedAt)
  );
}

function isNativeSlotCandidate(run: Run): boolean {
  if (!run.slotId) return false;
  const hasNativeOwnership =
    run.transport === 'native' ||
    Boolean(run.nativeOwnerPrincipalId) ||
    Boolean(run.agentContexts?.some((context) => context.nativeSession));
  if (!hasNativeOwnership) return false;
  return (
    !isTerminalRunStatus(run.status) ||
    Boolean(run.agentContexts?.some((context) => nativeWorkerBindingIsHeld(context.nativeSession)))
  );
}

function unindexRun(id: string): void {
  correlationRunIds.delete(id);
  const previousSlot = nativeSlotByRunId.get(id);
  if (previousSlot !== undefined) {
    const slotSet = nativeSlotRunIds.get(previousSlot);
    slotSet?.delete(id);
    if (slotSet && slotSet.size === 0) nativeSlotRunIds.delete(previousSlot);
    nativeSlotByRunId.delete(id);
  }
}

function syncRunIndexes(run: Run): void {
  if (isCorrelationCandidate(run)) correlationRunIds.add(run.id);
  else correlationRunIds.delete(run.id);

  const previousSlot = nativeSlotByRunId.get(run.id);
  const nextSlot = isNativeSlotCandidate(run) ? run.slotId! : undefined;
  if (previousSlot !== nextSlot) {
    if (previousSlot !== undefined) {
      const prevSet = nativeSlotRunIds.get(previousSlot);
      prevSet?.delete(run.id);
      if (prevSet && prevSet.size === 0) nativeSlotRunIds.delete(previousSlot);
      nativeSlotByRunId.delete(run.id);
    }
    if (nextSlot !== undefined) {
      let nextSet = nativeSlotRunIds.get(nextSlot);
      if (!nextSet) {
        nextSet = new Set<string>();
        nativeSlotRunIds.set(nextSlot, nextSet);
      }
      nextSet.add(run.id);
      nativeSlotByRunId.set(run.id, nextSlot);
    }
  }
}

/** Take a run out of the live store, and with it the list row derived for it. */
function removeLiveRun(id: string): void {
  runs.delete(id);
  unindexRun(id);
  forgetRunListRow(id);
}

/** Resolved persistence root shared by run-adjacent durable journals. */
export function runsDirectory(): string {
  return resolveRunsDir();
}

/** Read audit rows on demand, including archived runs. No routine run read loads the journal. */
export function readDecisionHistory(id: string): RunDecision[] {
  const live = decisionHistoryFile(path.join(runsDirectory(), `${id}.json`));
  const file =
    runs.has(id) || fs.existsSync(live)
      ? live
      : decisionHistoryFile(path.join(archivedRunsDirectory(), `${id}.json`));
  return readDecisionHistoryFile(file);
}

export const SESSION_ARCHIVES_DIRNAME = 'session-archives';

/** Run-owned opaque runner transcript snapshot. Next to `.runs/`, not inside the run JSON. */
export function runSessionArchiveDir(runId: string): string {
  return path.join(runStatePaths().sessionArchives, runId);
}

export function resolveRunLane(
  mode?: RunCreateParams['mode'],
  lane?: RunCreateParams['lane'],
): RunLane {
  if (lane) return lane;
  if (mode === 'validation') return 'validation';
  return 'production';
}

export function normalizeRunClassification(
  params: Pick<RunCreateParams, 'mode' | 'lane' | 'variant'>,
): { lane: RunLane; variant: string | null } {
  const lane = resolveRunLane(params.mode, params.lane);
  const variant = params.variant?.trim() ? params.variant.trim() : null;
  if (lane === 'comparison' && !variant) {
    throw new Error('Comparison lane requires a variant label.');
  }
  if (lane !== 'comparison' && variant) {
    throw new Error(`Variant is only allowed for comparison lane runs (got lane=${lane}).`);
  }
  if (params.mode === 'validation' && lane !== 'validation') {
    throw new Error('Validation mode requires lane=validation.');
  }
  return { lane, variant };
}

function stepsForFlow(
  flowType: FlowType,
  acceptanceContractVersion?: 1,
  engineState?: Run['engineState'],
): RunStep[] {
  const steps =
    pipelineStepsForRun({ flowType, acceptanceContractVersion, engineState }) ??
    FLOW_STEPS['fix-bug'];
  return steps.map((name) => ({ name, status: 'pending' as RunStepStatus }));
}

function inferredRunStartedAt(run: Pick<Run, 'steps' | 'createdAt'>): string {
  return (
    run.steps
      .map((step) => step.startedAt)
      .filter(
        (startedAt): startedAt is string => typeof startedAt === 'string' && startedAt.length > 0,
      )
      .sort()[0] ?? run.createdAt
  );
}

function initialAgentContextsForRun(
  run: Pick<
    Run,
    | 'id'
    | 'slotId'
    | 'flowType'
    | 'taskFile'
    | 'activeTaskFile'
    | 'metrics'
    | 'updatedAt'
    | 'status'
  >,
): AgentContext[] | undefined {
  if (!run.slotId) return undefined;
  const role = primaryRoleForFlow(run.flowType);
  const taskFile = agentContextTaskFile(run.taskFile, run.activeTaskFile);
  return [
    {
      id: contextIdFor(role),
      role,
      label: agentRoleLabel(role),
      status: agentContextStatusFromRunStatus(run.status),
      slotId: run.slotId,
      runId: run.id,
      taskFile,
      signalFile: signalFileForTask(taskFile),
      runner: run.metrics.runner,
      model: run.metrics.model,
      target: null,
      runnerSessionId: run.metrics.runnerSessionId,
      runnerSessionPath: run.metrics.runnerSessionPath,
      runnerSessionArchive: run.metrics.runnerSessionArchive,
      runnerSessionArchives: run.metrics.runnerSessionArchives,
      nudgeCount: run.metrics.nudgeCount,
      updatedAt: run.updatedAt,
    },
  ];
}

function syncPrimaryAgentContextStatus(
  run: Run,
  previousStatus: Run['status'],
  now: string,
  force = false,
): void {
  if ((!force && run.status === previousStatus) || !run.agentContexts?.length) return;
  const role = primaryRoleForFlow(run.flowType);
  const index = run.agentContexts.findIndex((ctx) => ctx.role === role);
  if (index === -1) return;

  const status = agentContextStatusFromRunStatus(run.status);
  const terminalStatuses: ReadonlySet<AgentContextStatus> = new Set([
    'complete',
    'failed',
    'blocked',
    'idle',
  ]);
  const completedAt = terminalStatuses.has(status) ? (run.completedAt ?? now) : undefined;
  run.agentContexts[index] = {
    ...run.agentContexts[index],
    status,
    updatedAt: now,
    ...(completedAt ? { completedAt } : { completedAt: undefined }),
  };
}

async function ensureDir(): Promise<void> {
  assertStorageVolumePresent(runsDirectory());
  if (!currentFarmPaths('gateway').envOverrides.includes('FARMSLOT_RUNS_DIR')) {
    await mkdir(runsDirectory(), { recursive: true });
    return;
  }
  // A configured root is created only inside an existing parent: recreating the missing
  // parents of an unmounted volume would put the farm's runs on the internal disk.
  await mkdir(runsDirectory()).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST') return;
    if (error.code === 'ENOENT' || error.code === 'EACCES')
      throw new Error(
        `FARMSLOT_RUNS_DIR ${runsDirectory()} cannot be created: its parent is missing or not writable (is its volume mounted?)`,
      );
    throw error;
  });
}

/** Per-run write chain so background and awaitable persists cannot reorder renames. */
const runPersistChains = new Map<string, Promise<void>>();

async function persistBody(run: Run, snapshot: Run = run, requireDurable = false): Promise<void> {
  if (isProductionRunsDir() && (isLeakedGatewayTestRun(run) || isSyntheticLeak(run))) {
    if (requireDurable) throw new Error('Claim override requires a durable run record.');
    console.warn(
      `[run-store] refusing to persist leaked test fixture run ${run.id} to production .runs/`,
    );
    return;
  }
  await ensureDir();
  const filePath = path.join(runsDirectory(), `${run.id}.json`);
  if (runs.get(run.id) !== run) return;
  // Atomic write: tmp + rename. Crash mid-write leaves the prior file intact instead
  // of truncating it — recoverActiveRuns can keep hydrating on restart.
  // Tmp suffix includes pid + random to avoid collisions across concurrent writers
  // (same reason ea0e8f6 scoped fleet-cache tmp files).
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  // Snapshot at write time so a later in-memory mutation cannot land an older
  // serialized body after a newer persistRunNow (chain still serializes, but
  // capture the object state this call intends to flush).
  const payload = JSON.stringify(snapshot, null, 2);
  await writeFile(tmpPath, payload, {
    encoding: 'utf-8',
    ...(run.transport === 'native' ? { mode: 0o600 } : {}),
  });
  if (run.transport === 'native' || requireDurable) {
    const file = await open(tmpPath, 'r');
    try {
      await file.sync();
    } finally {
      await file.close();
    }
  }
  if (runs.get(run.id) !== run) {
    try {
      await unlink(tmpPath);
    } catch (err) {
      console.warn(
        `[run-store] failed to remove stale temp file ${tmpPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return;
  }
  await rename(tmpPath, filePath);
  if (run.transport === 'native' || requireDurable) {
    const directory = await open(runsDirectory(), 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
}

async function enqueueRunWrite(id: string, write: () => Promise<void>): Promise<void> {
  const prev = runPersistChains.get(id) ?? Promise.resolve();
  const next = prev.then(write, write);
  runPersistChains.set(id, next);
  try {
    await next;
  } finally {
    if (runPersistChains.get(id) === next) {
      runPersistChains.delete(id);
    }
  }
}

function enqueueRunPersist(run: Run): Promise<void> {
  return enqueueRunWrite(run.id, () => persistBody(run));
}

function persistRunBackground(run: Run, reason: string): void {
  void enqueueRunPersist(run).catch((err) => {
    console.warn(
      `[run-store] failed to persist run ${run.id} after ${reason}: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
}

/**
 * Await durable write of a run (atomic tmp+rename). Used by the dispatch-queue
 * claim handoff so createRun is on disk before the queue row is dropped.
 * Serialized per run id with background persists.
 */
export async function persistRunNow(
  run: Run,
  reason = 'explicit',
  requireDurable = false,
): Promise<void> {
  try {
    await enqueueRunWrite(run.id, () => persistBody(run, run, requireDurable));
  } catch (err) {
    console.warn(
      `[run-store] failed to persist run ${run.id} after ${reason}: ${err instanceof Error ? err.message : String(err)}`,
    );
    throw err;
  }
}

/** A budget grant is durable before admissions can observe its effective limit. */
export async function commitRunReviewBudgetExtension(
  id: string,
  receipt: import('@farmslot/protocol').ReviewBudgetExtension,
  assertCurrent: (run: Run) => void | Promise<void>,
): Promise<void> {
  await enqueueRunWrite(id, async () => {
    const run = runs.get(id);
    if (!run) throw new Error('Run is unavailable');
    await assertCurrent(run);
    const receipts = [...(run.reviewBudgetExtensions ?? []), receipt];
    await persistBody(run, { ...run, reviewBudgetExtensions: receipts }, true);
    try {
      await assertCurrent(run);
    } catch (error) {
      await persistBody(run);
      throw error;
    }
    updateRun(id, { reviewBudgetExtensions: receipts });
  });
}

/** Commit the receipt before publishing its effective row. Shares the existing per-run write queue. */
type RunEvidenceReceipt =
  | import('@farmslot/protocol').ClaimUntestableOverrideReceipt
  | import('@farmslot/protocol').RecipeVisualJudgmentReceipt
  | import('@farmslot/protocol').BeforeAttemptAttestation;

async function commitRunEvidenceReceipt<R extends RunEvidenceReceipt>(
  id: string,
  field: 'claimOverrideReceipts' | 'visualJudgmentReceipts' | 'beforeAttemptAttestations',
  outputField: 'claimOverrideReceiptIds' | 'visualJudgmentReceiptIds' | undefined,
  build: (run: Run) => R,
  assertCurrent: (run: Run) => void | Promise<void>,
  outputReceiptIds?: (snapshot: Run) => string[],
): Promise<R> {
  let receipt: R | undefined;
  await enqueueRunWrite(id, async () => {
    const run = runs.get(id);
    if (!run) throw new Error('Run is unavailable');
    await assertCurrent(run);
    receipt = build(run);
    const prior: readonly RunEvidenceReceipt[] = run[field] ?? [];
    const existing = prior.find((entry) => entry.id === receipt!.id);
    if (existing) {
      if (field !== 'visualJudgmentReceipts' || !('moments' in existing) || !('moments' in receipt))
        return;
      const { settledReviewFindings: previous, ...original } = existing;
      const { settledReviewFindings: next, ...proposed } = receipt;
      if (!isDeepStrictEqual(original, proposed))
        throw new Error('A retained person judgment cannot be rewritten during settlement');
      if (isDeepStrictEqual(previous, next)) return;
      if (
        (existing.kind ?? 'person-reviewed') !== 'person-reviewed' ||
        existing.verdict !== 'confirmed'
      )
        throw new Error('Only a person confirmation can settle review findings');
      if (
        previous?.some((entry) => !next?.some((candidate) => isDeepStrictEqual(entry, candidate)))
      )
        throw new Error('A retained finding settlement cannot be removed');
    }
    const receipts = existing
      ? prior.map((entry) => (entry.id === receipt!.id ? receipt! : entry))
      : [...prior, receipt];
    const snapshot: Run = { ...run, [field]: receipts };
    if (outputReceiptIds && outputField) {
      const ids = outputReceiptIds(snapshot);
      snapshot.decisions = run.decisions.map((decision) =>
        decision.id === receipt!.decisionId &&
        !decision.resolvedAt &&
        decision.payload?.kind === 'output-review'
          ? { ...decision, payload: { ...decision.payload, [outputField]: ids } }
          : decision,
      );
    }
    await persistBody(run, snapshot, true);
    try {
      await assertCurrent(run);
    } catch (error) {
      // A stale person/source must not expose an accepted receipt after restart.
      await persistBody(run);
      throw error;
    }
    Object.assign(run, { [field]: receipts });
    if (outputReceiptIds && outputField) {
      const projected = snapshot.decisions.find(
        ({ id: decisionId }) => decisionId === receipt!.decisionId,
      )?.payload;
      if (projected?.kind === 'output-review')
        run.decisions = run.decisions.map((decision) =>
          decision.id === receipt!.decisionId &&
          !decision.resolvedAt &&
          decision.payload?.kind === 'output-review'
            ? {
                ...decision,
                payload: { ...decision.payload, [outputField]: projected[outputField] },
              }
            : decision,
        );
    }
    updateRun(id, {});
  });
  return receipt!;
}

export function commitRunClaimOverride(
  id: string,
  build: (run: Run) => import('@farmslot/protocol').ClaimUntestableOverrideReceipt,
  assertCurrent: (run: Run) => void,
  outputReceiptIds?: (snapshot: Run) => string[],
): Promise<import('@farmslot/protocol').ClaimUntestableOverrideReceipt> {
  return commitRunEvidenceReceipt(
    id,
    'claimOverrideReceipts',
    'claimOverrideReceiptIds',
    build,
    assertCurrent,
    outputReceiptIds,
  );
}

export function commitRunVisualJudgment(
  id: string,
  build: (run: Run) => import('@farmslot/protocol').RecipeVisualJudgmentReceipt,
  assertCurrent: (run: Run) => void | Promise<void>,
  outputReceiptIds?: (snapshot: Run) => string[],
): Promise<import('@farmslot/protocol').RecipeVisualJudgmentReceipt> {
  return commitRunEvidenceReceipt(
    id,
    'visualJudgmentReceipts',
    'visualJudgmentReceiptIds',
    build,
    assertCurrent,
    outputReceiptIds,
  );
}

/** An attestation is durable before a package preparation can admit its attempt. */
export function commitRunBeforeAttemptAttestation(
  id: string,
  build: (run: Run) => import('@farmslot/protocol').BeforeAttemptAttestation,
  assertCurrent: (run: Run) => void,
): Promise<import('@farmslot/protocol').BeforeAttemptAttestation> {
  return commitRunEvidenceReceipt(id, 'beforeAttemptAttestations', undefined, build, assertCurrent);
}

/**
 * Drop a never-durable (or abandonable) in-memory Run without analytics gating.
 * Used when queue handoff fails after create but before the run file lands.
 */
export async function discardUndurableRun(id: string): Promise<void> {
  const run = runs.get(id);
  if (!run) return;
  removeLiveRun(id);
  publishRunResources(captureRunResources(run), undefined, 'deleted');
  try {
    await unlink(path.join(runsDirectory(), `${id}.json`));
  } catch (err) {
    // A missing record is expected before the first persist; other failures could resurrect it.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  await rm(decisionHistoryFile(path.join(runsDirectory(), `${id}.json`)), { force: true });
}

// Synthetic-run detector. Test fixtures call createRun() directly, which
// writes to the shared runsDirectory(). When `t.after(cleanupRun)` hooks don't fire
// (test crash, abort, process kill) the fixtures stay on disk forever. The
// shape is unambiguous: status=done with no slot, no runner, every step still
// pending, no task files/PR/decisions, and near-zero lifetime. Quarantine these
// instead of silently deleting possible evidence.
export function isSyntheticLeak(run: Run): boolean {
  if (run.status !== 'done') return false;
  if (run.slotId !== null && run.slotId !== undefined) return false;
  if (run.metrics?.runner) return false;
  if (run.taskFile || run.activeTaskFile) return false;
  if (run.prNumber !== undefined && run.prNumber !== null) return false;
  if ((run.decisions ?? []).length > 0) return false;
  if (run.decisionHistoryCount) return false;
  if (run.steps.length === 0 || !run.steps.every((s) => s.status === 'pending')) return false;
  if (!run.createdAt || !run.completedAt) return false;
  const createdAt = Date.parse(run.createdAt);
  const completedAt = Date.parse(run.completedAt);
  if (!Number.isFinite(createdAt) || !Number.isFinite(completedAt)) return false;
  return completedAt >= createdAt && completedAt - createdAt <= 5 * 60 * 1000;
}

function syntheticLeakPurgeEnabled(): boolean {
  return process.env.FARMSLOT_PURGE_SYNTHETIC_LEAKS === '1';
}

async function quarantineRunFile(id: string, filePath: string, run?: Run): Promise<void> {
  await mkdir(quarantineDirectory(), { recursive: true });
  const dst = path.join(quarantineDirectory(), `${id}-${Date.now()}.json`);
  const sourceHistory = decisionHistoryFile(filePath);
  mergeDecisionHistoryFile(sourceHistory, decisionHistoryFile(dst));
  try {
    fs.renameSync(filePath, dst);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    if (!run) throw err;
    // A missing source record can still have a latest in-memory snapshot to preserve.
    fs.writeFileSync(dst, JSON.stringify(run, null, 2), 'utf-8');
  }
  fs.rmSync(sourceHistory, { force: true });
  console.warn(`[run-store] quarantined synthetic/leaked run ${id} -> ${dst}`);
}

export async function quarantineLeakedRun(run: Run): Promise<void> {
  const filePath = path.join(runsDirectory(), `${run.id}.json`);
  await quarantineRunFile(run.id, filePath, run);
  removeLiveRun(run.id);
  publishRunResources(captureRunResources(run), undefined, 'deleted');
}

function isRunStoreLeak(run: Run): boolean {
  return isSyntheticLeak(run) || isLeakedGatewayTestRun(run);
}

/**
 * Migrations applied to any run read from disk. Extracted so archived records get
 * the same treatment as live ones — an archived run loaded without these keeps a
 * missing `familyId`, which groups unrelated backlog items under one undefined
 * family and corrupts delivery lineage.
 *
 * Mutates `run` in place and returns whether anything changed, so callers can decide
 * whether the record needs re-persisting.
 */
export function normalizePersistedRun(run: Run): boolean {
  let changed = false;
  // Healthy waiting is a live monitor projection, never a cached liveness fact.
  if (run.waitingForOperator) {
    delete run.waitingForOperator;
    changed = true;
  }
  // Normalize legacy flow-type names at load so the UI never surfaces a
  // pre-rename value ('feature' → 'dev', 'merge-main' → 'update-branch').
  const normalizedFlow = normalizeFlowType((run as { flowType?: string }).flowType);
  if (run.flowType !== normalizedFlow) {
    run.flowType = normalizedFlow;
    changed = true;
  }
  // Normalize pre-rename CI-watch decision action ids (resolved + pending
  // buttons) so downstream replay/recovery consumers and the UI only ever
  // see the current id/label.
  for (const decision of run.decisions ?? []) {
    if (decision.resolvedAction) {
      const normalizedAction = normalizeCiActionId(decision.resolvedAction);
      if (decision.resolvedAction !== normalizedAction) {
        decision.resolvedAction = normalizedAction;
        changed = true;
      }
    }
    for (const action of decision.actions ?? []) {
      const normalizedId = normalizeCiActionId(action.id);
      if (action.id !== normalizedId) {
        action.id = normalizedId;
        changed = true;
      }
      if (action.label.includes('merge-main')) {
        action.label = action.label.replace(/merge-main/g, 'update-branch');
        changed = true;
      }
    }
  }
  // Normalize a persisted worker-template filename that still points at the
  // pre-rename template. The 'merge-main.md' template was renamed to
  // 'update-branch.md' in this rename; a legacy run resuming with the old
  // basename would otherwise wedge at write-task against a deleted file.
  if (run.taskTemplate?.fileName?.startsWith('merge-main')) {
    run.taskTemplate.fileName = run.taskTemplate.fileName.replace(/^merge-main/, 'update-branch');
    changed = true;
  }
  if (run.project === 'farmslot') {
    run.project = 'farmslot-farm';
    changed = true;
  }
  if (!run.familyId) {
    run.familyId = run.id;
    changed = true;
  }
  if (run.parentRunId === undefined) {
    run.parentRunId = null;
    changed = true;
  }
  if (!run.familyRootTicketOrPr) {
    run.familyRootTicketOrPr = run.ticketOrPr;
    changed = true;
  }
  if (!(run as any).lane) {
    (run as Run).lane = run.mode === 'validation' ? 'validation' : 'production';
    changed = true;
  }
  if ((run as any).variant === undefined) {
    (run as Run).variant = null;
    changed = true;
  }
  for (const decision of run.decisions ?? []) {
    if (decision.type !== 'retrospective') continue;
    let decisionChanged = false;
    decision.actions = decision.actions.map((action) => {
      if (action.id === 'accept' && action.label !== 'Accept for Learning') {
        decisionChanged = true;
        return { ...action, label: 'Accept for Learning' };
      }
      if (action.id === 'rework' && action.label !== 'Reject Learning') {
        decisionChanged = true;
        return { ...action, label: 'Reject Learning' };
      }
      return action;
    });
    if (decisionChanged) changed = true;
  }
  const legacyTier = backfillLegacySafetyTier(run);
  if (legacyTier !== null) {
    run.safetyTier = legacyTier;
    changed = true;
  }
  if (!run.startedAt && !isTerminalRunStatus(run.status)) {
    run.startedAt = inferredRunStartedAt(run);
    changed = true;
  }
  if (run.agentContexts === undefined && !isTerminalRunStatus(run.status)) {
    const agentContexts = initialAgentContextsForRun(run);
    if (agentContexts) {
      run.agentContexts = agentContexts;
      changed = true;
    }
  }
  // Older records stored launch lines with inlined pool credentials.
  for (const step of run.steps ?? []) if (redactStepOutputCommands(step.outputs)) changed = true;
  return changed;
}

export async function loadAllRuns(): Promise<void> {
  await ensureDir();
  let files: string[];
  try {
    files = await readdir(runsDirectory());
  } catch {
    return;
  }
  let quarantined = 0;
  let skippedSynthetic = 0;
  const ignored: string[] = [];
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    if (file.includes('.tmp.')) continue; // stray atomic-write artifacts
    try {
      const filePath = path.join(runsDirectory(), file);
      const raw = await readFile(filePath, 'utf-8');
      const run = parseRunRecordFile(file, raw);
      if (!run) {
        ignored.push(file);
        continue;
      }
      if (isLeakedGatewayTestRun(run)) {
        await quarantineRunFile(run.id, filePath, run);
        quarantined++;
        continue;
      }
      if (isSyntheticLeak(run)) {
        if (syntheticLeakPurgeEnabled()) {
          await quarantineRunFile(run.id, filePath, run);
          quarantined++;
          continue;
        }
        skippedSynthetic++;
      }
      const changed = normalizePersistedRun(run);
      const previous = runs.get(run.id);
      runs.set(run.id, run);
      syncRunIndexes(run);
      noteCostAccountingWrite(run);
      noteReviewWorkspaceRetirement(run, true);
      publishRunResources(
        captureRunResources(run),
        previous ? captureRunResources(previous) : undefined,
      );
      if (changed) {
        persistRunBackground(run, 'load migration');
      }
    } catch {
      console.warn(`[run-store] failed to load ${file}`);
    }
  }
  if (ignored.length > 0)
    console.log(
      `[run-store] ignored ${ignored.length} non-run JSON file(s): ${ignored.join(', ')}`,
    );
  if (quarantined > 0) console.log(`[run-store] quarantined ${quarantined} synthetic/leaked runs`);
  if (skippedSynthetic > 0)
    console.warn(
      `[run-store] found ${skippedSynthetic} synthetic/leaked run(s); set FARMSLOT_PURGE_SYNTHETIC_LEAKS=1 and restart to quarantine them`,
    );
  console.log(`[run-store] loaded ${runs.size} runs from disk`);
}

/**
 * Boundary validation + principal audit stamp for a requested one-dispatch
 * pressure override. The wire shape carries only machine/generation/reason;
 * the authenticated session originator is the sole authority for the audit
 * principal ('system' only for trusted in-process callers).
 */
function normalizePressureOverrideRequest(params: RunCreateParams): Run['pressureOverride'] {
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
function normalizePressureAdmissionRefRequest(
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

interface ReviewPredecessorAdmission {
  runId: string;
  generation: number;
  reviewId: string;
}

export interface RunRecordOptions {
  /** Exact stopped review being superseded. Internal only, never accepted from RPC parameters. */
  reviewPredecessor?: ReviewPredecessorAdmission;
  dispatchRequest?: RunCreateParams;
  /** Trusted internal handoff only. Never copied from RPC parameters. */
  nativeOwnerPrincipalId?: string;
  createdByPrincipalId?: string;
  createdByPrincipalGeneration?: number;
  /**
   * Generation-zero native owner a live admin request delegated this static
   * review to. It becomes creator and native owner; the session is recorded
   * only as requester.
   */
  delegatedReviewOwner?: string;
  /**
   * When true, skip fire-and-forget persist so the caller can await a
   * durable write after related handoff work (e.g. queue stamp) completes.
   * Used by queue claim create so the Run file cannot land before the stamp.
   */
  deferBackgroundPersist?: boolean;
  reviewQa?: import('@farmslot/protocol').ReviewQaDispatchSelection;
  workflowExecution?: import('@farmslot/protocol').PRExecutionProfile;
  qaAfterReview?: import('@farmslot/protocol').QaAfterReview;
  directReviewPublication?: import('@farmslot/protocol').DirectReviewPublication;
  /** Resolved per-run local Skills source override (validated in planRunCreation). */
  skillsSourceOverride?: import('@farmslot/protocol').RunSkillsSourceOverride;
}

export interface RunRecordBuildOptions extends RunRecordOptions {
  /** Trusted provisional replan identity. This builder never registers or persists the record. */
  runId?: string;
}

function normalizeTaskNote(params: RunCreateParams): string | undefined {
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
function creationRequestForFreeze(
  params: RunCreateParams,
  override: RunCreateParams | undefined,
): RunCreateParams {
  const selected = override ?? params;
  const taskNote = normalizeTaskNote(selected);
  if (!taskNote) {
    const { taskNote: _omitted, ...rest } = selected;
    return rest;
  }
  return { ...selected, taskNote };
}

export function buildRunRecord(params: RunCreateParams, options?: RunRecordBuildOptions): Run {
  if ('reviewPredecessor' in params)
    throw new Error('Review predecessor admission is gateway-owned');
  if ('sourceProvenance' in params) throw new Error('Source provenance is gateway-owned');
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
  if (params.flowType === 'qa' && options?.reviewQa?.flowType !== 'qa')
    throw new Error('QA creation requires a resolved farm profile');
  if (options?.reviewQa && options.reviewQa.flowType !== params.flowType)
    throw new Error('Resolved workflow does not match run flow');
  const parent = params.parentRunId ? runs.get(params.parentRunId) : undefined;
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
  const transport =
    explicitTransport ??
    (requestedRunner && getRunnerDefinition(requestedRunner).nativeOnly ? 'native' : undefined);
  // Refuse before a slot is found or prepared.
  if (requestedRunner) assertRunnerTransport(requestedRunner, transport ?? 'tmux');
  const nativeOwnerPrincipalId =
    transport === 'native' || (transport === 'tmux' && params.reviewWorkspaceTarget)
      ? (params.reviewWorkspaceTarget ? resolveReviewWorkspaceOwner : resolveNativeWorkerOwner)(
          options?.delegatedReviewOwner ??
            options?.nativeOwnerPrincipalId ??
            inheritableParentOwner(parent),
        )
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
  const predecessor = options?.reviewPredecessor;
  if (predecessor) {
    const reviewer = parent?.agentContexts?.find(
      (candidate) =>
        candidate.id === 'review' && candidate.role === 'review' && candidate.status === 'complete',
    );
    const target = reviewPRIdentity(params);
    const priorTarget = reviewPRIdentity(parent);
    if (
      !parent ||
      predecessor.runId !== parent.id ||
      predecessor.generation !== (parent.engineState?.generation ?? 0) ||
      parent.status !== 'blocked' ||
      parent.flowType !== 'review-pr' ||
      !parent.reviewWorkspace?.executionStoppedAt ||
      parent.transport !== 'tmux' ||
      parent.prWork?.kind !== 'review' ||
      !reviewer ||
      reviewer.reviewId !== predecessor.reviewId ||
      params.flowType !== 'review-pr' ||
      params.reviewMode !== 'warm' ||
      params.project !== parent.project ||
      params.transport !== parent.transport ||
      params.reviewWorkspaceTarget?.machine !== parent.reviewWorkspaceTarget?.machine ||
      params.reviewWorkspaceTarget?.machine !== parent.reviewWorkspace.machine ||
      params.runner !== reviewer.runner ||
      params.model !== reviewer.model ||
      (params.effort ?? null) !== (reviewer.effort ?? null) ||
      params.reviewContext?.reviewLineages.length !== 1 ||
      params.reviewContext.reviewLineages[0]?.reviewId !== predecessor.reviewId ||
      !target ||
      !priorTarget ||
      target.repository.toLowerCase() !== priorTarget.repository.toLowerCase() ||
      target.prNumber !== priorTarget.prNumber ||
      nativeOwnerPrincipalId !== parent.nativeOwnerPrincipalId ||
      createdByPrincipalId !== parent.createdByPrincipalId ||
      (createdByPrincipalGeneration ?? 0) !== (parent.createdByPrincipalGeneration ?? 0)
    )
      throw new Error('Review predecessor changed or is not eligible for an owned warm handoff');
  }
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
  const now = new Date().toISOString();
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
  const id = options?.runId ?? randomUUID();
  const familyId = params.familyId ?? id;
  const { lane, variant } = normalizeRunClassification(params);
  const reviewContext = comparisonReviewContext(params);
  if (reviewContext !== params.reviewContext) params = { ...params, reviewContext };
  const startRef = normalizeStartRefRequest(params);
  // Only pin a concrete safetyTier at create time when the runner is already
  // decided — either explicitly via params.runner, or implicitly by explicit
  // params.safetyTier. Deferred-runner runs (no params.runner) would otherwise
  // lock in Claude's fallback tier, then later FIND_SLOT can promote to a
  // different runner (e.g. Codex) whose default tier wouldn't be honored. In
  // that case, FIND_SLOT resolves the tier once the runner is chosen.
  assertSupportedRunnerSpelling(params.runner);
  const runnerExplicit =
    (typeof params.runner === 'string' && params.runner.trim() !== '') || Boolean(requestedHarness);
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
  const domain = params.domain?.trim() || undefined;
  const taskNote = normalizeTaskNote(params);
  if (domain !== undefined && !isValidDomainName(domain)) {
    throw new Error(
      `Invalid domain: ${String(params.domain)} — must be a lowercase slug (a-z, 0-9, '._-', no leading/trailing punctuation)`,
    );
  }
  if (params.pressureOverride && params.pressureAdmissionRef) {
    throw new Error('run.create accepts either pressureOverride or pressureAdmissionRef, not both');
  }
  const pressureOverride = normalizePressureOverrideRequest(params);
  const pressureAdmissionRef = normalizePressureAdmissionRefRequest(params);
  const normalizedRunner =
    typeof params.runner === 'string' && params.runner.trim() !== ''
      ? normalizeRunner(params.runner)
      : (requestedHarness?.runner ?? null);
  const resolvedHarnessProfile =
    requestedHarness?.profile ??
    (normalizedRunner ? resolveHarnessProfile(normalizedRunner) : undefined);
  const tierExplicit = params.safetyTier !== undefined;
  const resolvedTier = tierExplicit
    ? params.safetyTier
    : runnerExplicit && normalizedRunner
      ? runnerDefaultSafetyTier(normalizedRunner)
      : undefined;
  const resolvedModel =
    params.model && params.model !== 'unknown'
      ? params.model
      : normalizedRunner
        ? runnerDefaultModel(normalizedRunner)
        : null;
  const devInteractiveProfile =
    params.flowType === 'dev' && params.mode === 'interactive'
      ? (params.devInteractiveProfile ?? DEFAULT_DEV_INTERACTIVE_PROFILE)
      : undefined;
  const engineState: Run['engineState'] =
    params.reviewPolicy ||
    params.reviewSequence?.length ||
    devInteractiveProfile ||
    params.initialContext ||
    params.devChecklist?.length
      ? {
          ...params.engineState,
          ...(params.reviewPolicy || params.reviewSequence?.length
            ? {
                publishGate: {
                  ...params.engineState?.publishGate,
                  ...(params.reviewSequenceContext
                    ? {
                        reviewSequenceContext: parseReviewRequestContext(
                          params.reviewSequenceContext,
                          params.reviewSequence?.length ?? 0,
                        ),
                      }
                    : {}),
                  ...(params.reviewPolicy ? { reviewPolicy: params.reviewPolicy } : {}),
                  ...(params.reviewSequence?.length
                    ? { reviewSequence: params.reviewSequence }
                    : {}),
                },
              }
            : {}),
          ...(devInteractiveProfile || params.initialContext || params.devChecklist?.length
            ? {
                interactiveDev: {
                  ...params.engineState?.interactiveDev,
                  ...(devInteractiveProfile ? { profile: devInteractiveProfile } : {}),
                  ...(params.initialContext ? { initialContext: params.initialContext } : {}),
                  ...(params.devChecklist?.length ? { checklist: params.devChecklist } : {}),
                },
              }
            : {}),
        }
      : params.engineState;
  const run: Run = {
    ...(params.flowType === 'pr-complete' ? { acceptanceContractVersion: 1 as const } : {}),
    id,
    recordedEvidenceContractVersion: RECORDED_EVIDENCE_RUN_CONTRACT_VERSION,
    ...(options?.qaAfterReview ? { qaAfterReview: structuredClone(options.qaAfterReview) } : {}),
    ...(options?.directReviewPublication
      ? {
          reviewPublication: {
            direct: structuredClone(options.directReviewPublication),
            checkedAt: new Date().toISOString(),
          },
        }
      : {}),
    ...(transport ? { transport } : {}),
    ...(nativeOwnerPrincipalId ? { nativeOwnerPrincipalId } : {}),
    ...(nativeProfile ? { nativeProfile } : {}),
    ...(createdByPrincipalId ? { createdByPrincipalId } : {}),
    ...(createdByPrincipalGeneration !== undefined ? { createdByPrincipalGeneration } : {}),
    ...requester,
    familyId,
    parentRunId: params.parentRunId ?? null,
    familyRootTicketOrPr: params.familyRootTicketOrPr ?? params.ticketOrPr,
    lane,
    variant,
    taskTemplate: params.taskTemplate ? { ...params.taskTemplate } : undefined,
    executionTemplateId: params.executionTemplateId,
    ...(options?.skillsSourceOverride
      ? { skillsSourceOverride: structuredClone(options.skillsSourceOverride) }
      : {}),
    flowType: params.flowType,
    ...(options?.reviewQa
      ? {
          reviewQaContract: structuredClone(options.reviewQa.contract),
          ...(options.reviewQa.qa ? { qa: structuredClone(options.reviewQa.qa) } : {}),
        }
      : {}),
    mode: params.mode,
    devInteractiveProfile,
    status: 'created',
    project: params.project,
    ticketOrPr: params.ticketOrPr,
    app: params.app,
    ...(taskNote ? { taskNote } : {}),
    ...(domain ? { domain } : {}),
    ...(params.prepareProfile ? { prepareProfile: params.prepareProfile } : {}),
    ...(params.waitPolicy ? { waitPolicy: params.waitPolicy } : {}),
    ...(params.branchUpdateStrategy ? { branchUpdateStrategy: params.branchUpdateStrategy } : {}),
    effort: params.effort,
    ...(requestedHarness ? { requestedHarnessProfile: requestedHarness.profile.id } : {}),
    ...(resolvedHarnessProfile ? { harnessProfile: resolvedHarnessProfile } : {}),
    scripted: params.scripted,
    slotId: params.slotId ?? null,
    // Only a caller's request pins. A chained run's slot is the engine's own placement.
    requestedSlotId: options?.dispatchRequest?.slotId ?? null,
    reviewWorkspaceTarget: params.reviewWorkspaceTarget
      ? structuredClone(params.reviewWorkspaceTarget)
      : undefined,
    ...(options?.workflowExecution
      ? { workflowExecution: structuredClone(options.workflowExecution) }
      : {}),
    branch: params.branch ?? null,
    completionPolicy: params.completionPolicy,
    ...(params.pipelineReview === 'none' ? { pipelineReview: 'none' as const } : {}),
    ...(pressureOverride ? { pressureOverride } : {}),
    ...(pressureAdmissionRef ? { pressureAdmissionRef } : {}),
    startRef,
    prNumber: startRef ? undefined : (prNumberFromRunInput(params) ?? undefined),
    allowedSlots:
      Array.isArray(params.allowedSlots) && params.allowedSlots.length > 0
        ? [...params.allowedSlots]
        : null,
    backlogItemId: params.backlogItemId,
    workGraphId: params.workGraphId,
    workNodeId: params.workNodeId,
    launchPlanId: params.launchPlanId,
    launchCandidateId: params.launchCandidateId,
    launchGroupId: params.launchGroupId,
    launchSlotPolicy: params.launchSlotPolicy,
    launchAttempt: params.launchAttempt,
    taskFile: params.taskFile ?? null,
    steps: stepsForFlow(
      params.flowType,
      params.flowType === 'pr-complete' ? 1 : undefined,
      params.engineState,
    ),
    decisions: [],
    metrics: {
      nudgeCount: 0,
      model: resolvedModel,
      runner: normalizedRunner,
      runnerSessionId: null,
      runnerSessionPath: null,
    },
    reviewTier: params.reviewTier,
    reviewAutoFinish:
      params.flowType === 'review-pr' ? params.reviewAutoFinish === true : undefined,
    reviewMode:
      params.flowType === 'review-pr' ? resolveReviewMode({ run: params }) : params.reviewMode,
    reviewContext: params.reviewContext
      ? parseReviewRequestContext(params.reviewContext, 1)
      : undefined,
    reviewValidationDepth:
      params.flowType === 'review-pr' && !options?.reviewQa
        ? (params.reviewValidationDepth ?? 'static-code')
        : undefined,
    safetyTier: resolvedTier,
    // FIND_SLOT reads these, plus the devices of a slot a replay leaves.
    engineState: params.requiredCapabilities?.length
      ? {
          ...engineState,
          slotCapabilityRequirements: {
            capabilityIds: [...new Set(params.requiredCapabilities.map((id) => id.trim()))],
          },
        }
      : engineState,
    ticketData:
      params.ticketData?.source === 'manual'
        ? { ...params.ticketData, title: taskTitleText(params.ticketData.title) }
        : params.ticketData,
    ...(normalizeRunTags(params.tags).length > 0 ? { tags: normalizeRunTags(params.tags) } : {}),
    createdAt: now,
    startedAt: now,
    updatedAt: now,
  };
  run.agentContexts = initialAgentContextsForRun(run);
  run.sourcePlan = planRunSources(run.id, params.slotId);
  if (run.sourcePlan)
    run.dispatchRequest = captureRunCreationRequest(
      creationRequestForFreeze(params, options?.dispatchRequest),
    );
  return run;
}

export function createRun(params: RunCreateParams, options?: RunRecordBuildOptions): Run {
  assertGatewayStorageAvailable();
  if (params.flowType === 'review-pr') assertReviewWorkspaceAdmissionOpen(params);
  const run = buildRunRecord(params, options);
  if (runs.has(run.id)) throw new Error('Run creation identity is already registered');
  runs.set(run.id, run);
  syncRunIndexes(run);
  noteCostAccountingWrite(run);
  noteReviewWorkspaceRetirement(run);
  if (!options?.deferBackgroundPersist) {
    persistRunBackground(run, 'create');
  }
  publishRunResources(captureRunResources(run));
  return run;
}

export function getRun(id: string): Run | undefined {
  return runs.get(id);
}

export function getAllRuns(): Run[] {
  return [...runs.values()];
}

/** Active runs and runs retaining an uncleaned review workspace, independent of total run count. */
export function getCorrelationRuns(): Run[] {
  const result: Run[] = [];
  for (const id of correlationRunIds) {
    const run = runs.get(id);
    if (!run || !isCorrelationCandidate(run)) {
      correlationRunIds.delete(id);
      continue;
    }
    result.push(run);
  }
  return result;
}

/** Active or held native-owned runs bound to `slotId`, independent of total run count. */
export function getNativeRunsForSlot(slotId: string): Run[] {
  const ids = nativeSlotRunIds.get(slotId);
  if (!ids || ids.size === 0) return [];
  const result: Run[] = [];
  for (const id of ids) {
    const run = runs.get(id);
    if (!run || !isNativeSlotCandidate(run) || run.slotId !== slotId) {
      if (run) syncRunIndexes(run);
      else unindexRun(id);
      continue;
    }
    result.push(run);
  }
  return result;
}

/** Live runs in the order asked. Repeated ids are served once; ids with no live run are skipped. */
export function getLiveRunsByIds(ids: readonly string[]): Run[] {
  const seen = new Set<string>();
  const found: Run[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const run = runs.get(id);
    if (run) found.push(run);
  }
  return found;
}

export interface ListRunsFilter {
  status?: RunStatus;
  active?: boolean;
  limit?: number;
  flowType?: FlowType;
  project?: string;
  prNumber?: number;
  familyId?: string;
  lane?: RunLane;
  variant?: string | null;
  outcome?: string;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
  tags?: string[];
  sort?: 'newest' | 'oldest' | 'duration' | 'grade';
}

export interface SlotRunHistoryFilter {
  limit?: number;
}

const SLOT_RUN_HISTORY_DEFAULT_LIMIT = 25;
const SLOT_RUN_HISTORY_MAX_LIMIT = 100;

export function runRecordPath(runId: string): string {
  return path.join(runsDirectory(), `${runId}.json`);
}

export function listRunsForSlotHistory(
  slotId: string,
  filter?: SlotRunHistoryFilter,
): { runs: Run[]; totalCount: number } {
  const trimmedSlotId = slotId.trim();
  let result = [...runs.values()]
    .filter((r) => r.slotId === trimmedSlotId)
    .sort((a, b) => {
      return b.createdAt.localeCompare(a.createdAt);
    });

  const totalCount = result.length;
  const requestedLimit = filter?.limit ?? SLOT_RUN_HISTORY_DEFAULT_LIMIT;
  if (!Number.isFinite(requestedLimit) || requestedLimit <= 0) {
    throw new Error('slot history limit must be a positive finite number');
  }
  const limit = Math.min(SLOT_RUN_HISTORY_MAX_LIMIT, Math.floor(requestedLimit));
  result = result.slice(0, limit);
  return { runs: result, totalCount };
}

export function listRuns(filter?: ListRunsFilter): { runs: Run[]; totalCount: number } {
  // The client cache answers run.list from its stored rows with this same shared predicate.
  return runListPage([...runs.values()], filter ?? {});
}

export function listRunTags(): Array<{ tag: string; count: number }> {
  const counts = new Map<string, number>();
  for (const run of runs.values()) {
    for (const tag of normalizeRunTags(run.tags)) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

const workerAdoptionAuthorization = Symbol('verified worker adoption');

/** Only the verified adoption operation may change an existing run's transport. */
export function recordAdoptedTmuxWorker(id: string, partial: Partial<Run>): Run {
  const current = getRun(id);
  if (
    !current ||
    !['paused', 'blocked'].includes(current.status) ||
    partial.transport !== 'tmux' ||
    !partial.agentContexts?.some(
      (context) => context.adoptedAt && context.target?.paneId && context.runnerSessionId,
    )
  )
    throw new Error(
      'Verified worker adoption requires its paused/blocked run and exact tmux binding',
    );
  for (const context of current.agentContexts ?? []) {
    if (!context.nativeSession || context.nativeSession.releasedAt) continue;
    const replacement = partial.agentContexts.find((candidate) => candidate.id === context.id);
    if (
      replacement?.nativeSession ||
      !replacement?.nativeSessionHistory?.some(
        (binding) =>
          binding.sessionId === context.nativeSession!.sessionId &&
          binding.leaseId === context.nativeSession!.leaseId &&
          binding.closedAt &&
          binding.releasedAt,
      )
    )
      throw new Error('Worker adoption must archive every retired native task lease');
  }
  return updateRun(id, partial, workerAdoptionAuthorization);
}

/** Match exact occurrences first: older package-refresh rows can share an id and timestamp. */
function retainDecisionHistory(run: Run, decisions: RunDecision[]): RunDecision[] {
  if (decisions === run.decisions) return [];
  const remaining = new Map<string, RunDecision[]>();
  let readyIndex = -1;
  for (const [index, decision] of decisions.entries()) {
    if (decision.payload?.kind === 'ready') readyIndex = index;
    const entries = remaining.get(decision.id) ?? [];
    entries.push(decision);
    remaining.set(decision.id, entries);
  }
  noteCostReadyIndex(decisions, readyIndex);
  const unmatched = run.decisions.filter((decision) => {
    const entries = remaining.get(decision.id);
    const index = entries?.findIndex((entry) => isDeepStrictEqual(entry, decision)) ?? -1;
    if (index < 0) return true;
    entries!.splice(index, 1);
    return false;
  });
  // Updating a row keeps it; reopening a resolved row retires the previous occurrence.
  const retired = unmatched.filter((decision) => {
    const entries = remaining.get(decision.id);
    const index =
      entries?.findIndex(
        (entry) =>
          entry.createdAt === decision.createdAt && (!decision.resolvedAt || entry.resolvedAt),
      ) ?? -1;
    if (index < 0) return true;
    entries!.splice(index, 1);
    return false;
  });
  return retired;
}

/**
 * The PR a run links to: its `prNumber`, which is authoritative, and the repository of its PR
 * link. A link's own number can be a guess (the highest number the ticket names), so it is not
 * compared.
 */
function linkedPRIdentity(run: Pick<Run, 'prNumber' | 'links'>): {
  number?: number;
  repo?: string;
} {
  const url = run.links?.find((link) => link.label.toLowerCase() === 'pr')?.url;
  if (url === undefined) return { number: run.prNumber };
  const pull = parseGitHubPullUrl(url);
  return { number: run.prNumber, repo: (pull ? pull.repo : url).toLowerCase() };
}

/**
 * A recorded merge or close (`prState`, `mergedAt`) describes the PR the run was linked to when
 * it was observed. A different PR number, a PR link in another repository, or a removed PR link
 * clears them, so nothing reads the old PR's outcome as the new one's. Adding a first PR link
 * is not a relink.
 */
export function prSettlementCleared(
  run: Pick<Run, 'prNumber' | 'links' | 'prState' | 'mergedAt'>,
  next: Pick<Run, 'prNumber' | 'links'>,
): Pick<Run, 'prState' | 'mergedAt'> | undefined {
  if (run.prState === undefined && run.mergedAt === undefined) return undefined;
  return prRelinked(run, next) ? { prState: undefined, mergedAt: undefined } : undefined;
}

/** Whether `next` links another PR than `run`: a different number, or a PR link moved or removed. */
export function prRelinked(
  run: Pick<Run, 'prNumber' | 'links'>,
  next: Pick<Run, 'prNumber' | 'links'>,
): boolean {
  const before = linkedPRIdentity(run);
  const after = linkedPRIdentity(next);
  return (
    before.number !== after.number || (before.repo !== undefined && before.repo !== after.repo)
  );
}

export function updateRun(id: string, partial: Partial<Run>, authorization?: symbol): Run {
  const run = runs.get(id);
  if (!run) throw new Error(`Run not found: ${id}`);
  if (
    run.reviewWorkspace?.retirement &&
    !run.reviewWorkspace.cleanedAt &&
    (['project', 'ticketOrPr', 'prNumber', 'prWork'] as const).some(
      (key) => key in partial && !isDeepStrictEqual(partial[key], run[key]),
    )
  )
    throw new Error('Review identity cannot change while its workspace retirement is pending');
  if (
    run.reviewWorkspace?.retirement &&
    !run.reviewWorkspace.cleanedAt &&
    'reviewWorkspace' in partial &&
    (!partial.reviewWorkspace ||
      partial.reviewWorkspace.workspaceId !== run.reviewWorkspace.workspaceId ||
      !isDeepStrictEqual(partial.reviewWorkspace.retirement, run.reviewWorkspace.retirement))
  )
    throw new Error('Review workspace retirement identity cannot change before durable closeout');
  if (
    run.flowType === 'review-pr' &&
    isTerminalRunStatus(run.status) &&
    ((partial.status !== undefined && !isTerminalRunStatus(partial.status)) ||
      (partial.engineState !== undefined &&
        partial.engineState.generation !== run.engineState?.generation))
  )
    assertReviewWorkspaceAdmissionOpen(run);
  if (
    'decisionHistoryCount' in partial &&
    partial.decisionHistoryCount !== run.decisionHistoryCount
  )
    throw new Error('Decision history count is managed by the run store and cannot be replaced');
  if (
    'engineState' in partial &&
    !isDeepStrictEqual(
      partial.engineState?.publishGate?.humanPublicationAdoption,
      run.engineState?.publishGate?.humanPublicationAdoption,
    )
  )
    throw new Error('Human publication adoption receipts require the verified publication writer');
  const adopted = run.engineState?.publishGate?.humanPublicationAdoption;
  if (adopted && partial.prNumber != null && partial.prNumber !== adopted.prNumber)
    throw new Error('The attested publication PR identity is immutable');
  if (
    'visualJudgmentReceipts' in partial &&
    !isDeepStrictEqual(partial.visualJudgmentReceipts, run.visualJudgmentReceipts)
  )
    throw new Error('Visual judgment receipts require the verified gateway writer');
  if (
    'claimOverrideReceipts' in partial &&
    !isDeepStrictEqual(partial.claimOverrideReceipts, run.claimOverrideReceipts)
  )
    throw new Error('Claim override receipts require the verified gateway writer');
  if (
    'beforeAttemptAttestations' in partial &&
    !isDeepStrictEqual(partial.beforeAttemptAttestations, run.beforeAttemptAttestations)
  )
    throw new Error('Before attempt attestations require the verified gateway writer');
  if (
    'reviewPublication' in partial &&
    !isDeepStrictEqual(partial.reviewPublication?.direct, run.reviewPublication?.direct)
  )
    throw new Error('Direct publication authority is immutable');
  if ('qaAfterReview' in partial) {
    const before = run.qaAfterReview;
    const after = partial.qaAfterReview;
    if (
      !before ||
      !after ||
      before.version !== after.version ||
      before.capturedAt !== after.capturedAt ||
      !isDeepStrictEqual(before.selection, after.selection) ||
      !isDeepStrictEqual(before.execution, after.execution) ||
      !isDeepStrictEqual(before.review, after.review)
    ) {
      throw new Error('Automatic QA admission snapshot cannot be added, removed or changed');
    }
  }
  if (
    'transport' in partial &&
    (partial.transport ?? 'tmux') !== (run.transport ?? 'tmux') &&
    authorization !== workerAdoptionAuthorization
  )
    throw new Error('Worker transport is fixed for the run; create a new run to switch transport');
  if ('nativeProfile' in partial && !isDeepStrictEqual(partial.nativeProfile, run.nativeProfile))
    throw new Error(
      'Native configuration is fixed for the run; login rotation keeps the same profile',
    );
  if (
    'nativeOwnerPrincipalId' in partial &&
    partial.nativeOwnerPrincipalId !== run.nativeOwnerPrincipalId
  )
    throw new Error('Native run ownership cannot be changed');
  if (
    'createdByPrincipalId' in partial &&
    partial.createdByPrincipalId !== run.createdByPrincipalId
  )
    throw new Error('Run creator cannot be changed');
  if (
    'createdByPrincipalGeneration' in partial &&
    partial.createdByPrincipalGeneration !== run.createdByPrincipalGeneration
  )
    throw new Error('Run creator generation cannot be changed');
  if (
    run.agentContexts?.some((context) => nativeWorkerBindingIsHeld(context.nativeSession)) &&
    (('slotId' in partial && partial.slotId !== run.slotId) ||
      ('project' in partial && partial.project !== run.project))
  )
    throw new Error('Close or transfer the native worker before changing its slot or project');
  if ('agentContexts' in partial) {
    for (const context of run.agentContexts ?? []) {
      const binding = context.nativeSession;
      if (!binding || !nativeWorkerBindingIsHeld(binding)) continue;
      const next = partial.agentContexts?.find((item) => item.id === context.id)?.nativeSession;
      if (next?.sessionId !== binding.sessionId || next.leaseId !== binding.leaseId)
        throw new Error(
          'Native worker ownership cannot be discarded before confirmed close or transfer',
        );
    }
  }
  const previousResources = captureRunResources(run);
  const previousStatus = run.status;
  const statusProvided = Object.prototype.hasOwnProperty.call(partial, 'status');
  if (
    run.engineState?.operatorForceCompleted === true &&
    statusProvided &&
    partial.status !== 'done'
  ) {
    console.warn(
      `[run-store] ignored stale status '${partial.status}' for operator-force-completed run ${id}`,
    );
    return run;
  }
  const updatedAt = new Date().toISOString();

  const activating =
    isTerminalRunStatus(run.status) &&
    partial.status !== undefined &&
    !isTerminalRunStatus(partial.status);
  const rebindingPR =
    partial.prNumber !== undefined ||
    partial.prWork !== undefined ||
    partial.prPublications !== undefined ||
    partial.ticketOrPr !== undefined ||
    partial.project !== undefined ||
    partial.links !== undefined;
  if ((activating || rebindingPR) && !isTerminalRunStatus(partial.status ?? run.status)) {
    assertPRRunActivation({ ...run, ...partial }, getAllRuns());
  }

  const shouldInvalidateRecipeRunGroups =
    (Object.prototype.hasOwnProperty.call(partial, 'liveRecipeContext') &&
      !isDeepStrictEqual(partial.liveRecipeContext ?? null, run.liveRecipeContext ?? null)) ||
    (Object.prototype.hasOwnProperty.call(partial, 'taskFile') &&
      partial.taskFile !== run.taskFile) ||
    (Object.prototype.hasOwnProperty.call(partial, 'slotId') && partial.slotId !== run.slotId) ||
    (Object.prototype.hasOwnProperty.call(partial, 'project') && partial.project !== run.project);
  // A real transition only: re-applying the same status (a restart resuming its
  // step) is not progress for the Runs list.
  const statusChanged = statusProvided && partial.status !== previousStatus;
  const retired = partial.decisions ? retainDecisionHistory(run, partial.decisions) : [];
  appendDecisionHistoryFile(decisionHistoryFile(path.join(runsDirectory(), `${id}.json`)), retired);
  const decisionHistoryCount = (run.decisionHistoryCount ?? 0) + retired.length;
  if ('agentContexts' in partial) {
    const retained = registerContextSessionUsage(run, updatedAt);
    if (retained) run.sessionUsage = retained;
  }
  // A new PR identity starts unsettled; values the same update sets explicitly still win.
  const settlement =
    'prNumber' in partial || 'links' in partial
      ? prSettlementCleared(run, {
          prNumber: 'prNumber' in partial ? partial.prNumber : run.prNumber,
          links: 'links' in partial ? partial.links : run.links,
        })
      : undefined;
  Object.assign(
    run,
    settlement ?? {},
    partial,
    { updatedAt },
    decisionHistoryCount ? { decisionHistoryCount } : {},
    statusChanged ? { statusChangedAt: updatedAt } : {},
  );
  noteReviewWorkspaceRetirement(run);
  syncPrimaryAgentContextStatus(run, previousStatus, updatedAt, statusProvided);
  if ('agentContexts' in partial || statusChanged || 'sessionUsage' in partial) {
    const rows = registerContextSessionUsage(run, updatedAt);
    if (rows) run.sessionUsage = rows;
  }
  if (shouldInvalidateRecipeRunGroups) {
    invalidateRecipeRunGroupCache(id);
  }
  // Invalidate the per-run live-recipe-context memo only when fields that
  // affect what attachLiveRecipeContext reads from disk actually change.
  // Hot-path mutations (engineState, ciWatchState, monitorState, status flips,
  // bumpRunGeneration, mutateDedup ticks) do NOT touch artifact files, so
  // invalidating on those would defeat the memo's whole purpose — the
  // 4-9 callers fanning out per panel-open burst would each redo the load
  // every time a step ticked through. The fields below are the ones that
  // genuinely change the disk-resolution path or the recipe context payload.
  //
  // ⚠ MAINTAINERS: if loadLiveRecipeContextForRun ever starts reading another
  // Run field, ADD IT HERE. The first 4 mirror LiveRecipeReadCtx
  // (live-recipe-context.ts) — that's the canonical surface for disk-affecting
  // fields. Without this list staying in sync, mutations to the new field
  // would silently leave the memo serving stale data for up to 1s.
  const memoInvalidatingFields: Array<keyof Run> = [
    'liveRecipeContext',
    'taskFile',
    'slotId',
    'project',
    'prNumber',
    'branch',
    'flowType',
    'familyId',
  ];
  if (
    memoInvalidatingFields.some((field) => Object.prototype.hasOwnProperty.call(partial, field))
  ) {
    invalidateLiveRecipeContextMemo(id);
  }
  // Emit the terminal analytics record once the run has both a terminal status and a
  // completedAt (so wall-clock is accurate). emitAnalyticsForTerminalRun sets
  // run.analyticsEmittedAt only after the append durably succeeds (not synchronously), so the
  // flag means "written". A second updateRun within the append window may append a duplicate
  // line; that is deduped by runId at query time and is harmless.
  if (isTerminalRunStatus(run.status) && run.completedAt) {
    // Fire-and-forget: the run stays in the store, so a dropped append is recoverable via
    // analyticsBackfill. Swallow-with-log here is deliberate — a telemetry write must not break
    // run completion. Eviction paths (archive/delete) await + skip eviction on failure instead.
    emitAnalyticsForTerminalRun(run)?.catch((err) => {
      console.warn(
        `[run-store] analytics append failed for ${id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }
  syncRunIndexes(run);
  noteCostAccountingWrite(run);
  persistRunBackground(run, 'update');
  publishRunResources(captureRunResources(run), previousResources);
  return run;
}

/**
 * Clear a workflow-owned task path only while that same task still owns it.
 * A reviewer/fix cleanup can finish after its successor has already published
 * a new active task; an unconditional clear would erase the successor.
 */
export function clearRunActiveTaskFile(id: string, expectedTaskFile: string): Run {
  const run = runs.get(id);
  if (!run) throw new Error(`Run not found: ${id}`);
  if (run.activeTaskFile !== expectedTaskFile) return run;
  return updateRun(id, { activeTaskFile: undefined });
}

export function updateRunAgentContexts(
  id: string,
  mutator: (run: Run, contexts: AgentContext[]) => AgentContext[],
): Run {
  const run = runs.get(id);
  if (!run) throw new Error(`Run not found: ${id}`);
  const currentContexts =
    run.agentContexts && run.agentContexts.length > 0
      ? run.agentContexts
      : (initialAgentContextsForRun(run) ?? []);
  return updateRun(id, { agentContexts: mutator(run, currentContexts) });
}

export function updateRunStep(id: string, stepName: string, update: Partial<RunStep>): Run {
  const run = runs.get(id);
  if (!run) throw new Error(`Run not found: ${id}`);
  if (run.engineState?.operatorForceCompleted === true) {
    console.warn(
      `[run-store] ignored stale step update '${stepName}' for force-completed run ${id}`,
    );
    return run;
  }

  const step = run.steps.find((s) => s.name === stepName);
  if (!step) throw new Error(`Step not found: ${stepName}`);
  // Command outputs are persisted, broadcast and served: keep credential names only.
  const outputs = update.outputs && { ...update.outputs };
  const partial = redactStepOutputCommands(outputs) ? { ...update, outputs } : update;

  // A step that stops running ends a wait still open on it (a claim not yet
  // granted, a decision a worker signal outran): that time stays queue time.
  // A step that ends keeps its duration so far on every path, a throw included;
  // one reset to pending does not.
  const stops =
    step.status === 'running' && partial.status !== undefined && partial.status !== 'running';
  if (stops) {
    const startedMs = step.startedAt ? Date.parse(step.startedAt) : NaN;
    Object.assign(step, {
      ...(!('queuedSince' in partial) ? closeStepWait(step) : {}),
      ...(partial.status !== 'pending' && !('durationMs' in partial) && Number.isFinite(startedMs)
        ? { durationMs: Math.max(0, Date.now() - startedMs) }
        : {}),
      ...partial,
    });
  } else {
    Object.assign(step, partial);
  }
  run.updatedAt = new Date().toISOString();
  if (stepName === 'dispatch' || stepName.includes('review')) noteCostAccountingWrite(run);
  persistRunBackground(run, 'step update');
  publishRunResources(captureRunResources(run));
  return run;
}

function assertNativeWorkersReleased(run: Run): void {
  if (hasReviewWorkspaceRetirement(run.id))
    throw new Error(
      'Review workspace ownership cannot leave the run store before durable cleanup closeout',
    );
  if (run.reviewWorkspace && !run.reviewWorkspace.cleanedAt && !run.reviewWorkspace.transferredTo) {
    throw new Error(
      'Review workspace ownership cannot leave the run store before checkout cleanup',
    );
  }
  if (run.agentContexts?.some((context) => nativeWorkerBindingIsHeld(context.nativeSession)))
    throw new Error(
      'Native worker ownership cannot leave the run store before confirmed close or transfer',
    );
}

async function withCompletionFailureEviction(
  id: string,
  evict: () => Promise<boolean>,
): Promise<boolean> {
  const run = runs.get(id);
  if (!run || !isCompletionPrerequisiteFailure(run)) return evict();
  // Reuse the archive fence so replay cannot reclaim ownership during the
  // asynchronous slot/provider checks and durable eviction.
  await withRunTransition(id, async () => {
    assertRunNotArchiving(id);
    beginRunArchive(id);
  });
  try {
    return await evict();
  } finally {
    endRunArchive(id);
  }
}

async function assertCompletionFailureReleased(run: Run, operation: string): Promise<void> {
  if (!isCompletionPrerequisiteFailure(run)) return;
  if (run.slotId)
    throw new Error(`Cannot ${operation} active run ${run.id}: release slot ${run.slotId} first`);
  const { getRuntimeCapabilityRegistry } = await import('../methods/runtime-capabilities.js');
  await getRuntimeCapabilityRegistry().assertRunReleased(run.id);
}

/**
 * A failed append before eviction keeps the run and clears its analytics flag so a later retry
 * appends again. An earlier append may have landed and published the flag meanwhile; the reset is
 * published the same way, so readers (and the run list version) see the served run.
 */
function clearAnalyticsFlagForRetry(run: Run): void {
  if (run.analyticsEmittedAt === undefined) return;
  run.analyticsEmittedAt = undefined;
  if (runs.get(run.id) === run) publishRunResources(captureRunResources(run));
}

export async function deleteRun(id: string): Promise<boolean> {
  return withCompletionFailureEviction(id, () => deleteRunBody(id));
}

async function deleteRunBody(id: string): Promise<boolean> {
  const run = runs.get(id);
  if (!run) return false;
  if (run.output?.cleanupPending || run.output?.closeError)
    throw new Error(`Cannot delete run ${id} before output closeout cleanup finishes`);
  if (!isTerminalRunStatus(run.status)) {
    throw new Error(`Cannot delete active run ${id} (status=${run.status})`);
  }
  assertNativeWorkersReleased(run);
  await assertCompletionFailureReleased(run, 'delete');
  if (run.backlogReconcilePending) {
    throw new Error(`Cannot delete run ${id} while backlog reconciliation is pending`);
  }
  if (run.decisions?.some((d) => d.type === 'improvement' && !d.resolvedAt)) {
    console.warn(`[run-store] deleting run ${id} with unresolved improvement decision(s)`);
  }
  // Catch-all: write analytics before the run leaves the store, in case it reached a terminal
  // state without flowing through updateRun with a completedAt set. Await the append and DON'T
  // delete if it fails — a deleted run is gone from the store and unrecoverable by backfill.
  const deleteEmit = emitAnalyticsForTerminalRun(run);
  if (deleteEmit) {
    try {
      await deleteEmit;
    } catch (err) {
      clearAnalyticsFlagForRetry(run);
      console.warn(
        `[run-store] keeping run ${id}: analytics append failed before delete: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }
  removeLiveRun(id);
  publishRunResources(captureRunResources(run), undefined, 'deleted');
  try {
    await unlink(path.join(runsDirectory(), `${id}.json`));
  } catch {
    /* file may not exist */
  }
  await rm(decisionHistoryFile(path.join(runsDirectory(), `${id}.json`)), { force: true });
  try {
    await rm(runSessionArchiveDir(id), { recursive: true, force: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw err;
  }
  return true;
}

function archivedRunsDirectory(): string {
  return path.join(runsDirectory(), 'archive');
}

/**
 * Archived runs leave the live map but stay durable on disk, so any projection
 * that claims historical lineage must read them too — archiving is exactly the
 * "outside the current page" case. Cached because roadmap delivery reads this per
 * request; every archive write (`archiveRun`, a retained mutation, `deleteArchivedRun`) updates
 * its one record.
 * `deleteRun` unlinks from `runsDirectory()` and never touches the archive directory.
 */
let archivedRunsCache: Run[] | null = null;
const archivedRunsById = new Map<string, Run>();
/**
 * Bumped on every archive write so a union of live and archived runs that awaited across one
 * retries, instead of missing a run that moved between the two halves meanwhile.
 */
let archivedRunsGeneration = 0;
/** The one scan of the archive directory in flight; concurrent cold readers share it. */
let archivedRunsScan: Promise<Run[]> | null = null;
/**
 * Archive records written while a scan is in flight (null: deleted). The scan may have read a
 * file before or after its write, so the scan's result takes these on top when it lands.
 */
const archivedRunWrites = new Map<string, Run | null>();

/** An archive file's record as every reader sees it: parsed, then the live load's migrations. */
function archivedRunRecord(file: string, raw: string): Run | null {
  const archived = parseRunRecordFile(file, raw);
  // Same migrations as the live load. Without them a pre-backfill archive keeps
  // a missing familyId and every such run groups under one undefined family,
  // merging lineage across unrelated backlog items.
  if (archived) normalizePersistedRun(archived);
  return archived;
}

function withArchivedRunWrite(cached: Run[], id: string, record: Run | null): Run[] {
  const kept = cached.filter((run) => run.id !== id);
  return record ? [...kept, record] : kept;
}

/**
 * One archive file was written (its exact JSON) or deleted (null). The cache takes that one
 * record instead of being dropped: the next read does not parse the whole archive again.
 */
function recordArchivedRunWrite(id: string, raw: string | null): void {
  // A file that is not a run record is skipped by a scan, so it has no entry here either.
  const record = raw === null ? null : archivedRunRecord(`${id}.json`, raw);
  archivedRunsGeneration++;
  if (archivedRunsCache) {
    archivedRunsCache = withArchivedRunWrite(archivedRunsCache, id, record);
    if (record) archivedRunsById.set(id, record);
    else archivedRunsById.delete(id);
  } else if (archivedRunsScan) archivedRunWrites.set(id, record);
  // With neither a cache nor a scan, the next scan reads the file itself.
}

/**
 * Forget the cached archive so the next read scans the directory again. The store updates its
 * cache on its own writes; this is for an archive directory changed by something else.
 */
export function forgetArchivedRuns(): void {
  archivedRunsGeneration++;
  archivedRunsCache = null;
  archivedRunsById.clear();
  // A scan already in flight may predate the outside change: let it finish for its waiters,
  // but do not let it become the cache.
  archivedRunsScan = null;
  archivedRunWrites.clear();
}

/**
 * The first call after startup reads and parses every file in the archive directory, once:
 * concurrent callers share that scan. Later calls are served from the cache.
 */
export async function getArchivedRuns(): Promise<Run[]> {
  if (archivedRunsCache) return archivedRunsCache;
  if (archivedRunsScan) return archivedRunsScan;
  const scan: Promise<Run[]> = scanArchivedRuns().then(
    (loaded) => {
      // A scan the store has since forgotten answers its waiters but is not the cache.
      if (archivedRunsScan !== scan) return loaded;
      let cached = loaded;
      for (const [id, record] of archivedRunWrites)
        cached = withArchivedRunWrite(cached, id, record);
      archivedRunWrites.clear();
      archivedRunsScan = null;
      for (const run of cached) archivedRunsById.set(run.id, run);
      archivedRunsCache = cached;
      return cached;
    },
    (error: unknown) => {
      // A failed scan caches nothing; the next reader scans again and sees the same failure.
      if (archivedRunsScan === scan) {
        archivedRunWrites.clear();
        archivedRunsScan = null;
      }
      throw error;
    },
  );
  archivedRunsScan = scan;
  return scan;
}

async function scanArchivedRuns(): Promise<Run[]> {
  let files: string[];
  try {
    files = await readdir(archivedRunsDirectory());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const loaded: Run[] = [];
  for (const file of files) {
    if (!file.endsWith('.json') || file.includes('.tmp.')) continue;
    const filePath = path.join(archivedRunsDirectory(), file);
    try {
      const archived = archivedRunRecord(file, await readFile(filePath, 'utf-8'));
      if (!archived) {
        console.warn(`[run-store] skipping non-run archive file ${file}`);
        continue;
      }
      loaded.push(archived);
    } catch (err) {
      // One unreadable archive record must not blind every lineage read. Skipping
      // it is explicit recovery: the file stays on disk for inspection. A file deleted
      // between the listing and its read lands here too.
      console.warn(
        `[run-store] skipping unreadable archived run ${file}: ${(err as Error).message.slice(0, 200)}`,
      );
    }
  }
  return loaded;
}

/**
 * Live runs unioned with archived ones, deduped by id with the live record winning.
 * A background persist racing `archiveRun` can recreate `runs/<id>.json` after the
 * archive copy is written, so after a restart the same id loads from both directories.
 * Concatenating without dedup double-counts run families and clears `archivedOnly`.
 */
export async function getAllRunsWithArchived(): Promise<Run[]> {
  for (;;) {
    const generation = archivedRunsGeneration;
    const byId = new Map<string, Run>();
    for (const run of await getArchivedRuns()) byId.set(run.id, run);
    for (const run of getAllRuns()) byId.set(run.id, run);
    if (generation !== archivedRunsGeneration) continue;
    return [...byId.values()];
  }
}

/** Synchronous admission checks fail closed until an archived record has been loaded. */
export function getCachedRunWithArchived(id: string): Run | undefined {
  return getRun(id) ?? archivedRunsById.get(id);
}

/** Quarantined run ids (`<id>-<ms>.json`), rebuilt only when the directory changes. */
let quarantinedIds: { mtimeMs: number; ids: Set<string> } | undefined;

/** Undefined when the quarantine directory cannot be read: nothing can then be shown absent. */
async function quarantinedRunIds(): Promise<ReadonlySet<string> | undefined> {
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(quarantineDirectory())).mtimeMs;
  } catch (error) {
    // No quarantine directory means nothing was ever quarantined.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    return undefined;
  }
  if (quarantinedIds?.mtimeMs !== mtimeMs) {
    let files: string[];
    try {
      files = await readdir(quarantineDirectory());
    } catch {
      // An unreadable listing proves nothing; the caller keeps the record possibly present.
      return undefined;
    }
    const ids = new Set(files.flatMap((file) => /^(.+)-\d+\.json$/.exec(file)?.slice(1) ?? []));
    quarantinedIds = { mtimeMs, ids };
  }
  return quarantinedIds.ids;
}

/**
 * Whether no record of `id` exists: not live, and no live, archived or quarantined file. A
 * lookup miss alone is not absence, since an archive scan skips records it cannot read.
 */
export async function runRecordAbsent(id: string): Promise<boolean> {
  if (getRun(id)) return false;
  for (const file of [runRecordPath(id), path.join(archivedRunsDirectory(), `${id}.json`)]) {
    try {
      await stat(file);
      return false;
    } catch (error) {
      // Only a missing file shows absence; any other failure leaves the record possibly present.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
  }
  const quarantined = await quarantinedRunIds();
  return quarantined !== undefined && !quarantined.has(id) && !getRun(id);
}

/** Read historical authority without making archived runs eligible for execution. */
export async function getRunWithArchived(id: string): Promise<Run | undefined> {
  const live = getRun(id);
  if (live) return live;
  const loaded = await getArchivedRuns();
  // The cache is indexed by id; only a scan the store has since forgotten needs a search.
  const archived =
    loaded === archivedRunsCache ? archivedRunsById.get(id) : loaded.find((run) => run.id === id);
  return getRun(id) ?? archived;
}

/** Claim the stopped source once, including when its result record was archived. */
export async function claimReviewWorkspaceTransfer(
  id: string,
  expected: NonNullable<Run['reviewWorkspace']>,
  successor: NonNullable<NonNullable<Run['reviewWorkspace']>['transferredTo']>,
  assertCurrent: (prior: Run) => void,
): Promise<Run> {
  const check = (run: Run) => {
    assertRunNotArchiving(id);
    assertCurrent(run);
    const { transferredTo, ...binding } = run.reviewWorkspace ?? {};
    const expectedBinding = { ...expected };
    delete expectedBinding.transferredTo;
    if (
      !isTerminalRunStatus(run.status) ||
      !run.reviewWorkspace?.executionStoppedAt ||
      run.reviewWorkspace.cleanedAt ||
      run.reviewWorkspace.retirement ||
      !isDeepStrictEqual(binding, expectedBinding) ||
      (transferredTo && !isDeepStrictEqual(transferredTo, successor))
    )
      throw new Error('Retained review workspace is unavailable or already transferred');
  };
  return commitRetainedRunMutation(
    id,
    (run) => ({
      ...run,
      reviewWorkspace: { ...run.reviewWorkspace!, transferredTo: successor },
    }),
    check,
  );
}

/**
 * A continuation that never launched gives the workspace it claimed back to the live run it came
 * from, so that run's retained checkout and reviewer stay continuable.
 */
export async function returnReviewWorkspaceTransfer(
  predecessorId: string,
  successorId: string,
): Promise<Run> {
  return commitRetainedRunMutation(
    predecessorId,
    (run) => {
      const { transferredTo: _returned, ...workspace } = run.reviewWorkspace!;
      return { ...run, reviewWorkspace: workspace };
    },
    (run) => {
      // Only a live predecessor takes it back: an archived one has nothing to reclaim it.
      assertRunNotArchiving(predecessorId);
      if (getRun(predecessorId) !== run)
        throw new Error('An archived review cannot take its workspace back');
      if (run.reviewWorkspace?.transferredTo?.runId !== successorId)
        throw new Error('Retained review workspace is not held by this continuation');
    },
  );
}

/** Retention records the restore manifest without evicting live or archived history. */
export async function recordRunStorageArchive(id: string, manifest: string): Promise<void> {
  const url = pathToFileURL(manifest).href;
  await commitRetainedRunMutation(
    id,
    (run) =>
      run.links?.some((link) => link.url === url)
        ? run
        : { ...run, links: [...(run.links ?? []), { label: 'Storage archive', url }] },
    // A descriptive link grants no lifecycle authority; staging checks ownership separately.
    () => undefined,
  );
}

/**
 * A release parked a run's own branch commits. Written durably on the live or
 * archived run, every attempt, before the slot resets.
 */
export async function recordParkedRunCommits(
  id: string,
  record: ParkedRunCommits,
  beforeRef?: string,
): Promise<void> {
  await commitRetainedRunMutation(
    id,
    (run) => {
      const existing = run.parkedCommits?.find((entry) => entry.ref === record.ref);
      if (existing)
        return record.prunedAt
          ? {
              ...run,
              parkedCommits: run.parkedCommits?.map((entry) =>
                entry.ref === record.ref ? record : entry,
              ),
            }
          : run;
      const records = [...(run.parkedCommits ?? [])];
      // Historical backfill must not replace the already authoritative replay head.
      const before = beforeRef ? records.findIndex((entry) => entry.ref === beforeRef) : -1;
      records.splice(before < 0 ? records.length : before, 0, record);
      return { ...run, parkedCommits: records };
    },
    // A parking receipt grants no lifecycle authority; the release claim checks ownership.
    () => undefined,
  );
}

/**
 * Runs a release of `slotId` for run `runId` and, when it frees the slot, records how long it
 * took on the run. A run already archived keeps its record as it was: the timing is an
 * observation, not part of the archived execution.
 */
export async function timeRunSlotRelease<T extends { released: boolean }>(
  runId: string,
  slotId: string,
  release: () => Promise<T>,
  /** Read after `release` settles: where the release spent its time, when it measured that. */
  breakdown?: () =>
    | Pick<NonNullable<Run['slotRelease']>, 'phasesMs' | 'bundleLock' | 'exec'>
    | undefined,
): Promise<T> {
  const startedAt = Date.now();
  const result = await release();
  if (result.released && getRun(runId))
    updateRun(runId, {
      slotRelease: {
        slotId,
        startedAt: new Date(startedAt).toISOString(),
        durationMs: Date.now() - startedAt,
        ...breakdown?.(),
      },
    });
  return result;
}

/** Ownership release records its checkout without rewriting archived execution. */
export async function recordRunReleasedCheckout(
  id: string,
  checkout: NonNullable<Run['releasedCheckout']>,
): Promise<void> {
  await commitRetainedRunMutation(
    id,
    (run) => ({ ...run, releasedCheckout: checkout }),
    () => undefined,
  );
}

interface RetainedArtifactBackfill {
  taskFile: string;
  generation: number | undefined;
  manifestDigest: string;
  ref: RunArtifactBundleRef;
  missingData: string[];
}

/** Backfill retained bytes without rewriting live or archived execution history. */
export async function recordRetainedArtifactBackfill(
  id: string,
  input: RetainedArtifactBackfill,
): Promise<void> {
  await commitRetainedRunMutation(
    id,
    (run) => {
      if (!run.output)
        throw new Error('Run output changed during retention. Retry the current snapshot.');
      return {
        ...run,
        artifactBundle: input.ref,
        output: {
          ...run.output,
          artifactBundle: input.ref,
          retentionMissingData: input.missingData,
        },
      };
    },
    (run) => {
      if (
        run.taskFile !== input.taskFile ||
        run.engineState?.generation !== input.generation ||
        run.output?.manifestDigest !== input.manifestDigest
      )
        throw new Error('Run output changed during retention. Retry the current snapshot.');
    },
  );
}

/** Only follow-up delivery state may change on an archived review. */
export async function updateQaFollowUp(
  id: string,
  patch: Partial<
    Pick<
      NonNullable<Run['qaAfterReview']>,
      'state' | 'teamId' | 'submissionId' | 'intentId' | 'error'
    >
  >,
): Promise<boolean> {
  let changed = false;
  await enqueueRunWrite(id, async () => {
    const run = await getRunWithArchived(id);
    if (!run?.qaAfterReview) return;
    const next = { ...run.qaAfterReview, ...patch };
    if (isDeepStrictEqual(run.qaAfterReview, next)) return;
    next.checkedAt = new Date().toISOString();
    if (getRun(id) === run) {
      run.qaAfterReview = next;
      publishRunResources(captureRunResources(run));
      await persistBody(run);
    } else {
      const file = path.join(archivedRunsDirectory(), `${run.id}.json`);
      const temporary = `${file}.tmp.${randomUUID()}`;
      const raw = JSON.stringify({ ...run, qaAfterReview: next }, null, 2);
      await writeFile(temporary, raw, { mode: 0o600 });
      await rename(temporary, file);
      recordArchivedRunWrite(run.id, raw);
      publishRunResources(captureRunResources(run));
    }
    changed = true;
  });
  return changed;
}

/** Publication receipts remain durable when the source review is archived. */
export async function updateReviewPublication(
  id: string,
  patch: Partial<Pick<NonNullable<Run['reviewPublication']>, 'receipt' | 'error'>>,
): Promise<void> {
  await enqueueRunWrite(id, async () => {
    const run = await getRunWithArchived(id);
    if (!run) throw new Error('Review run is unavailable');
    const publication = { ...run.reviewPublication, ...patch, checkedAt: new Date().toISOString() };
    if (getRun(id) === run) {
      run.reviewPublication = publication;
      publishRunResources(captureRunResources(run));
      await persistBody(run);
    } else {
      const file = path.join(archivedRunsDirectory(), `${run.id}.json`);
      const temporary = `${file}.tmp.${randomUUID()}`;
      const raw = JSON.stringify({ ...run, reviewPublication: publication }, null, 2);
      await writeFile(temporary, raw, { mode: 0o600 });
      await rename(temporary, file);
      recordArchivedRunWrite(run.id, raw);
      publishRunResources(captureRunResources(run));
    }
  });
}

export interface RunPublicationMutation {
  prNumber: number;
  links: Run['links'];
  prPublications: Run['prPublications'];
  publishGate?: NonNullable<Run['engineState']>['publishGate'];
  decisions?: Run['decisions'];
}

class RetainedRunWriteConflict extends Error {}

/** Narrow callers share the existing per-run durable mutation queue. */
async function commitRetainedRunMutation(
  id: string,
  build: (run: Run) => Run,
  assertCurrent: (run: Run) => void,
  validateActivation = true,
): Promise<Run> {
  let committed!: Run;
  await enqueueRunWrite(id, async () => {
    const live = getRun(id);
    const file = path.join(archivedRunsDirectory(), `${id}.json`);
    // Read the raw archive so load-time migrations do not rewrite historical execution.
    const run: Run = live ?? JSON.parse(await readFile(file, 'utf-8'));
    if (run.id !== id) throw new Error('Publication run identity changed');
    const authority = live ?? structuredClone(run);
    if (!live) normalizePersistedRun(authority);
    assertCurrent(authority);
    const previousResources = captureRunResources(run);
    const snapshot = build(run);
    if (live && validateActivation && !isTerminalRunStatus(snapshot.status))
      assertPRRunActivation(snapshot, getAllRuns());
    const retired = retainDecisionHistory(run, snapshot.decisions);
    appendDecisionHistoryFile(
      decisionHistoryFile(live ? path.join(runsDirectory(), `${id}.json`) : file),
      retired,
    );
    if (retired.length) {
      snapshot.decisionHistoryCount = (run.decisionHistoryCount ?? 0) + retired.length;
      // If persistence races and rolls back, the appended audit rows still exist.
      if (live) live.decisionHistoryCount = snapshot.decisionHistoryCount;
    }
    const baseline = structuredClone(run);
    if (live) {
      await persistBody(live, snapshot, true);
      try {
        assertCurrent(live);
        if (getRun(id) !== live || !isDeepStrictEqual(live, baseline))
          throw new RetainedRunWriteConflict('Run changed during publication persistence');
      } catch (error) {
        // Keep the current execution authoritative if a runtime/auth change raced the write.
        await persistBody(live, live, true);
        throw error;
      }
      Object.assign(live, snapshot);
      syncRunIndexes(live);
      invalidateLiveRecipeContextMemo(id);
      publishRunResources(captureRunResources(live), previousResources);
      committed = live;
    } else {
      const temporary = `${file}.tmp.${randomUUID()}`;
      const raw = JSON.stringify(snapshot, null, 2);
      await writeFile(temporary, raw, { mode: 0o600 });
      const handle = await open(temporary, 'r');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      assertCurrent(authority);
      if (getRun(id)) throw new Error('Archived publication run was restored during persistence');
      await rename(temporary, file);
      recordArchivedRunWrite(id, raw);
      publishRunResources(captureRunResources(snapshot), previousResources);
      const directory = await open(archivedRunsDirectory(), 'r');
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
      committed = snapshot;
    }
  });
  return committed;
}

/** Use the run store's durable transaction for debrief dispatch and candidate admission. */
export async function commitRunTaskDebrief(
  id: string,
  build: (run: Run) => Partial<Pick<Run, 'taskDebrief' | 'priorTaskDebriefBundles' | 'decisions'>>,
  assertCurrent: (run: Run) => void,
): Promise<Run> {
  // Completion and provider usage can update unrelated run fields during fsync.
  // Rebuild against the new live run and recheck the accepted attempt on every retry.
  for (let attempt = 1; ; attempt++) {
    try {
      return await commitRetainedRunMutation(
        id,
        (run) => ({ ...run, ...build(run) }),
        assertCurrent,
        false,
      );
    } catch (error) {
      if (!(error instanceof RetainedRunWriteConflict) || attempt === 4) throw error;
    }
  }
}

/** Publication-only transaction. Archived execution is never loaded into the live map. */
export function commitRunPublication(
  id: string,
  build: (run: Run) => RunPublicationMutation,
  assertCurrent: (run: Run) => void = () => {},
): Promise<Run> {
  return commitRetainedRunMutation(
    id,
    (run) => {
      const patch = build(run);
      return {
        ...run,
        ...prSettlementCleared(run, patch),
        prNumber: patch.prNumber,
        links: patch.links,
        prPublications: patch.prPublications,
        ...(patch.publishGate
          ? { engineState: { ...run.engineState, publishGate: patch.publishGate } }
          : {}),
        ...(patch.decisions ? { decisions: patch.decisions } : {}),
      };
    },
    assertCurrent,
  );
}

/** Persist all attachment links before exposing them; execution and proof stay byte-preserved. */
export function commitRunGraphAttachment(
  id: string,
  binding: Pick<Run, 'workGraphId' | 'workNodeId' | 'stack'>,
  assertCurrent: (run: Run) => void,
): Promise<Run> {
  return commitRetainedRunMutation(id, (run) => ({ ...run, ...binding }), assertCurrent);
}

export async function archiveRun(id: string): Promise<boolean> {
  return withCompletionFailureEviction(id, async () => {
    let archived = false;
    await enqueueRunWrite(id, async () => {
      archived = await archiveRunBody(id);
    });
    return archived;
  });
}

/**
 * Whether a blocked run is still its slot's current run. A fleet refresh re-holds
 * a blocked run's slot, so a settled blocked run can still own it.
 */
export async function blockedRunOwnsSlot(run: Run): Promise<boolean> {
  return (
    run.status === 'blocked' &&
    Boolean(run.slotId) &&
    (await readSlotField(run.slotId!, 'current_run_id')) === run.id
  );
}

/**
 * Archive refusals that need no slot I/O. run.archive checks them before it
 * releases a blocked run's slot, so it never releases and then refuses.
 */
export function assertRunArchivable(run: Run): void {
  if (run.output?.cleanupPending || run.output?.closeError)
    throw new Error(`Cannot archive run ${run.id} before output closeout cleanup finishes`);
  // A settled blocked run counts as active for recovery and the inventory, but
  // nothing can advance it; archiving is the operator's way to close it while
  // keeping the blocked outcome (unlike cancel, which overwrites it).
  if (!isTerminalRunStatus(run.status) && !isSettledBlockedRun(run)) {
    throw new Error(`Cannot archive active run ${run.id} (status=${run.status})`);
  }
  if (run.backlogReconcilePending) {
    throw new Error(`Cannot archive run ${run.id} while backlog reconciliation is pending`);
  }
}

async function archiveRunBody(id: string): Promise<boolean> {
  const run = runs.get(id);
  if (!run) return false;
  assertRunArchivable(run);
  // The live store is what keeps the orphan reconciler off a blocked run's
  // slot. If the slot row still names this run, something (a preserved
  // runner, an unfinished release) still owns it; evicting the run would let
  // the reconciler lifecycle-reset the slot around a live worker.
  if (await blockedRunOwnsSlot(run)) {
    throw new Error(
      `Cannot archive blocked run ${id}: slot ${run.slotId} still lists it as current run (release the slot first)`,
    );
  }
  assertNativeWorkersReleased(run);
  await assertCompletionFailureReleased(run, 'archive');
  // A blocked run is not a terminal outcome, so emitAnalyticsForTerminalRun
  // returns null for it on purpose: the archived JSON is its record and the
  // analytics sink only counts done / failed / cancelled runs.
  // Catch-all: write the analytics record before the run is evicted. Await it and DON'T archive
  // if it fails — backfill scans the live store, not the archive, so an evicted run with no sink
  // record would be unrecoverable.
  const archiveEmit = emitAnalyticsForTerminalRun(run);
  if (archiveEmit) {
    try {
      await archiveEmit;
    } catch (err) {
      clearAnalyticsFlagForRetry(run);
      console.warn(
        `[run-store] keeping run ${id}: analytics append failed before archive: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }
  await mkdir(archivedRunsDirectory(), { recursive: true });
  const src = path.join(runsDirectory(), `${id}.json`);
  const dst = path.join(archivedRunsDirectory(), `${id}.json`);
  const archivedRun: Run = { ...run, archivedAt: new Date().toISOString() };
  mergeDecisionHistoryFile(decisionHistoryFile(src), decisionHistoryFile(dst));
  // Write the stamped archive record directly to the archive destination. A
  // pending background persist from the terminal status update may still be
  // racing on src; renaming src could move that stale pre-archive JSON and lose
  // archivedAt. Direct dst write makes the archived record authoritative.
  const archivedRaw = JSON.stringify(archivedRun, null, 2);
  fs.writeFileSync(dst, archivedRaw, { encoding: 'utf-8', flush: true });
  const archiveDirectory = fs.openSync(archivedRunsDirectory(), 'r');
  try {
    fs.fsyncSync(archiveDirectory);
  } finally {
    fs.closeSync(archiveDirectory);
  }
  // Evict only after both the archive copy and live-file removal succeed. Reporting
  // an unlink failure after eviction tells callers the archive failed while leaving
  // no live run to retry; the temporary duplicate is harmless because combined reads
  // dedupe with the live record winning.
  try {
    fs.unlinkSync(src);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    // Source absence is expected when the run file was already removed or never
    // persisted before archive; dst above is the durable archived copy.
  }
  fs.rmSync(decisionHistoryFile(src), { force: true });
  removeLiveRun(id);
  recordArchivedRunWrite(id, archivedRaw);
  publishRunResources(captureRunResources(archivedRun));
  try {
    await rm(runSessionArchiveDir(id), { recursive: true, force: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw err;
  }
  return true;
}

const taskDirectoryOf = (taskFile: string) => path.resolve(path.dirname(taskFile));

const admittingTaskDirectories = new Map<string, number>();

/**
 * Hold a task directory while a run that names it is admitted, until it is registered
 * or refused. Run retention leaves held directories in place (ADR-039 Amendment 2).
 */
export async function withTaskAdmission<T>(
  taskFile: string | undefined,
  admit: () => Promise<T>,
): Promise<T> {
  if (!taskFile) return admit();
  const dir = taskDirectoryOf(taskFile);
  admittingTaskDirectories.set(dir, (admittingTaskDirectories.get(dir) ?? 0) + 1);
  try {
    return await admit();
  } finally {
    const holds = admittingTaskDirectories.get(dir)! - 1;
    if (holds) admittingTaskDirectories.set(dir, holds);
    else admittingTaskDirectories.delete(dir);
  }
}

export function hasTaskAdmissions(): boolean {
  return admittingTaskDirectories.size > 0;
}

export function isTaskDirectoryAdmitting(dir: string): boolean {
  return admittingTaskDirectories.has(path.resolve(dir));
}

/** Every task directory a run names: its task, its active task and its agents' tasks. */
export function runTaskDirectories(run: Run): string[] {
  return [run.taskFile, run.activeTaskFile, ...(run.agentContexts ?? []).map((c) => c.taskFile)]
    .filter((file): file is string => typeof file === 'string')
    .map(taskDirectoryOf);
}

/** Run retention removes an archived record and its session archive (ADR-039 Amendment 2). */
export async function deleteArchivedRun(id: string): Promise<boolean> {
  const previous = (await getArchivedRuns()).find((run) => run.id === id);
  try {
    await unlink(path.join(archivedRunsDirectory(), `${id}.json`));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  await rm(decisionHistoryFile(path.join(archivedRunsDirectory(), `${id}.json`)), { force: true });
  recordArchivedRunWrite(id, null);
  const current = getRun(id);
  publishRunResources(
    captureRunResources(current ?? previous ?? { id, familyId: id, decisions: [] }),
    previous ? captureRunResources(previous) : undefined,
    current ? 'updated' : 'deleted',
  );
  await rm(runSessionArchiveDir(id), { recursive: true, force: true });
  return true;
}

const CLEANUP_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export async function cleanupRuns(
  dryRun: boolean,
  archive: (run: Run) => Promise<boolean> = (run) => archiveRun(run.id),
): Promise<{ taskDirsRemoved: string[]; runsArchived: string[]; syntheticRunsDeleted: string[] }> {
  const taskDirsRemoved: string[] = [];
  const runsArchived: string[] = [];
  const syntheticRunsDeleted: string[] = [];
  const now = Date.now();
  // Enumerate before anything is archived or deleted, so an unreadable projects dir fails
  // the cleanup before it has changed anything.
  const taskRoots = await projectTaskRoots();

  // Delete leaked test fixtures. They never represented real worker execution,
  // so archiving them would only move noisy data elsewhere.
  for (const [id, run] of runs) {
    if (!isRunStoreLeak(run)) continue;
    syntheticRunsDeleted.push(id);
    if (!dryRun) {
      const filePath = path.join(runsDirectory(), `${id}.json`);
      await quarantineRunFile(id, filePath, run);
      removeLiveRun(id);
      publishRunResources(captureRunResources(run), undefined, 'deleted');
    }
  }

  // Snapshot ownership before archiving evicts failed/cancelled runs from the
  // live map. Dry-run and real cleanup must evaluate the same task directories.
  const cleanupRunSnapshot = [...runs.values()].filter((run) => !isRunStoreLeak(run));
  const archivedTaskDirectories = new Set((await getArchivedRuns()).flatMap(runTaskDirectories));

  // Scan for failed/cancelled runs older than 7 days → archive.
  // Active, held, gated, and CI-watching runs never enter this branch.
  for (const [id, run] of runs) {
    if (run.status !== 'failed' && run.status !== 'cancelled') continue;
    if (runNeedsExecutionStorage(run)) continue;
    const age = now - new Date(run.updatedAt).getTime();
    if (age < CLEANUP_AGE_MS) continue;
    if (!dryRun) {
      try {
        await archive(run);
      } catch (err) {
        // Explicit recovery: a run still carrying `backlogReconcilePending` refuses to
        // archive by design. Skip it so one unsettled run cannot abort the sweep for
        // every later run; the next pass takes it once reconciliation clears the marker.
        console.warn(
          `[run-store] cleanup skipped ${id}: ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }
    }
    runsArchived.push(id);
  }

  // Scan task dirs for orphaned tasks from failed/cancelled runs
  for (const { root: tasksDir } of taskRoots) {
    let taskDirs: string[];
    try {
      taskDirs = await readdir(tasksDir);
    } catch {
      continue;
    }

    for (const td of taskDirs) {
      const taskPath = path.join(tasksDir, td);
      const taskStat = await stat(taskPath).catch(() => null);
      if (!taskStat?.isDirectory()) continue;
      if (now - taskStat.mtimeMs < CLEANUP_AGE_MS) continue;
      if (archivedTaskDirectories.has(taskPath)) continue;

      // Check if any run references this task dir
      const matchingRuns = cleanupRunSnapshot.filter((r) =>
        runTaskDirectories(r).includes(taskPath),
      );
      if (
        matchingRuns.length &&
        matchingRuns.every(
          (run) =>
            (run.status === 'failed' || run.status === 'cancelled') &&
            !runNeedsExecutionStorage(run) &&
            !run.output &&
            !run.reviewResult &&
            !run.artifactBundle &&
            !run.decisions.length &&
            !run.steps.some((step) =>
              Boolean(
                step.outputs?.artifactManifest ||
                step.outputs?.artifacts ||
                step.outputs?.reportPath,
              ),
            ),
        )
      ) {
        taskDirsRemoved.push(taskPath);
        if (!dryRun) {
          // Remove task dir recursively
          const { rm } = await import('node:fs/promises');
          try {
            await rm(taskPath, { recursive: true, force: true });
          } catch (err) {
            console.warn(
              `[run-store] failed to remove task dir ${taskPath}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
    }
  }

  return { taskDirsRemoved, runsArchived, syntheticRunsDeleted };
}

function runStatePaths() {
  const paths = currentFarmPaths('gateway');
  return paths.layout === 'legacy' && runsDirectory() !== paths.state.runs
    ? { ...paths.state, sessionArchives: path.join(runsDirectory(), SESSION_ARCHIVES_DIRNAME) }
    : paths.state;
}
