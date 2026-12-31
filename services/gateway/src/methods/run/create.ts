// Run creation entrypoint and durable handoff / source-creation orchestration.
import { Events, type Run, type RunCreateParams, type RunCreateResult } from '@farmslot/protocol';

import { linkDirectRunToMatchingBacklog } from '../../backlog/store.js';
import { assertGatewayStorageAvailable } from '../../core/storage-volume.js';
import { assertPinnedRunNativeCoverage } from '../../evals/native-coverage-guard.js';
import { assertFarmAdmissionOpen } from '../../host-services/farm-packs.js';
import { normalizeStartRefRequest } from '../../projects/start-ref-policy.js';
import { captureRunResources, publishRunResources } from '../../resources/run-changes.js';
import { assertReviewWorkspaceAdmitted } from '../../review-workspaces/admission.js';
import {
  assertReviewWorkspaceAdmissionOpen,
  useReviewWorkspaceStorage,
} from '../../review-workspaces/storage-use.js';
import { setRunFlags, startRun } from '../../run-engine/orchestrator.js';
import { refreshRunLinks } from '../../run-engine/run-links.js';
import {
  buildRunRecord,
  createRun,
  getRun,
  listRuns,
  persistRunNow,
  type RunRecordBuildOptions,
  updateRun,
  withTaskAdmission,
} from '../../runs/store.js';
import type { WorkerTransportDefault } from '../../runs/worker-transport.js';
import { runTransportDefault } from '../../runs/worker-transport-default.js';
import { captureRunCreationRequest } from '../../sources/creation-request.js';
import { machineSources } from '../../sources/machine-sources.js';
import { withSourceCreationPlan } from '../../sources/runtime.js';

import { runArchive } from './admin.js';
import { planRunCreation } from './create-plan.js';
import {
  assertDuplicateRunAllowed,
  assertExpectedQaSelection,
  failedRunsToReplace,
  type QueuedQaExpectation,
  type RunCreateInternalOptions,
  type RunCreationPlan,
  type RunEmit,
} from './create-types.js';
import { assertValidTicketData } from './ticket-data-validation.js';
import { jiraTicketDataForCreate } from './ticket-policy.js';

/** Read only when the planned request leaves its transport open; PR automation owns its own. */
async function transportDefaultForCreate(
  params: RunCreateParams,
  plan: RunCreationPlan,
  options: RunCreateInternalOptions,
): Promise<WorkerTransportDefault | undefined> {
  if (params.transport !== undefined || params.parentRunId || options.prWork) return undefined;
  return runTransportDefault(params, plan.projectRunner);
}

function recordOptions(
  plan: RunCreationPlan,
  options: RunCreateInternalOptions,
  dispatchRequest: ReturnType<typeof captureRunCreationRequest>,
  transportDefault: WorkerTransportDefault | undefined,
): RunRecordBuildOptions {
  return {
    ...(transportDefault ? { transportDefault } : {}),
    runId: options.sourceCreationRunId,
    dispatchRequest,
    deferBackgroundPersist: Boolean(options.awaitPersist),
    workflowExecution: plan.workflowExecution,
    reviewQa: plan.reviewQa,
    priorQa: plan.priorQa,
    qaAfterReview: plan.qaAfterReview,
    directReviewPublication: plan.directReviewPublication,
    ...(plan.skillsSourceOverride ? { skillsSourceOverride: plan.skillsSourceOverride } : {}),
    ...(options.origin ? { origin: options.origin } : {}),
    ...(plan.staticReviewOwner?.requester
      ? { delegatedReviewOwner: plan.staticReviewOwner.ownerId }
      : {}),
  };
}

/** Raises every refusal `createRun` would on these inputs, registering and persisting nothing. */
function assertRunCreatable(params: RunCreateParams, options: RunRecordBuildOptions): void {
  assertFarmAdmissionOpen({ project: params.project });
  assertGatewayStorageAvailable();
  if (params.flowType === 'review-pr') assertReviewWorkspaceAdmissionOpen(params);
  buildRunRecord(params, options);
}

function createRunRecordFromPlan(
  params: RunCreateParams,
  plan: RunCreationPlan,
  options: RunCreateInternalOptions,
  dispatchRequest: ReturnType<typeof captureRunCreationRequest>,
  expectedQa: QueuedQaExpectation | undefined,
  transportDefault: WorkerTransportDefault | undefined,
): Run {
  // Again: planning and the ticket read took a while, and an import may have started since.
  assertFarmAdmissionOpen({ project: params.project });
  options.beforeCreate?.();
  // The ticket read awaited after the planner's duplicate check; a replace has archived by now.
  assertDuplicateRunAllowed({ ...params, replaceFailed: false }, listRuns({ active: true }).runs);
  if (plan.workspaceAdmission) assertReviewWorkspaceAdmitted(plan.workspaceAdmission);
  assertExpectedQaSelection(plan.reviewQa, expectedQa);
  // Defer background persist on the claim handoff path so the Run file cannot
  // appear on disk before durableStamp writes the queue runId (restart would
  // otherwise redispatch an unstamped row while the Run already exists).
  let run = createRun(params, recordOptions(plan, options, dispatchRequest, transportDefault));
  if (run.sourcePlan && options.sourceCallerRequest) {
    run.slotId = options.sourceCallerRequest.slotId ?? null;
  }
  // Apply the resolved execution-template snapshot before the first durable
  // handoff write so a crash cannot leave a stamped Run without the queue-time
  // template hash (find-slot would then accept a later template change).
  // On the awaitPersist path, mutate in-memory only — do not use updateRun,
  // which schedules a background persist that can land before the queue stamp.
  if (plan.executionTemplateSnapshot) {
    if (options.awaitPersist) {
      run.executionTemplate = plan.executionTemplateSnapshot;
      run.updatedAt = new Date().toISOString();
    } else {
      run = updateRun(run.id, { executionTemplate: plan.executionTemplateSnapshot });
    }
  }
  // Stamp runId / handoff marker before any await so concurrent reclaim sees
  // that create already succeeded (claim re-validation alone is not enough).
  options.afterCreateSync?.(run);
  return run;
}

/** `--replace`: archive, through the ordinary run archive, each failed run blocking this create. */
async function archiveFailedRunsForReplace(params: RunCreateParams, emit: RunEmit): Promise<void> {
  for (const run of failedRunsToReplace(params, listRuns({ active: true }).runs)) {
    await runArchive({ runId: run.id }, emit);
    console.log(`[run-create] replaced failed run ${run.id.slice(0, 8)} on ${params.ticketOrPr}`);
  }
}

async function softLinkDirectRunToBacklog(
  run: Run,
  options: RunCreateInternalOptions,
): Promise<Run> {
  const link = await linkDirectRunToMatchingBacklog(run);
  if (link.action !== 'linked') return run;
  const existingContext = run.engineState?.interactiveDev?.initialContext?.trim();
  const backlogContext = link.initialContext.trim();
  const initialContext = existingContext?.includes(backlogContext)
    ? existingContext
    : existingContext && backlogContext.includes(existingContext)
      ? backlogContext
      : [backlogContext, existingContext].filter(Boolean).join('\n\n');
  const linkedState: Pick<Run, 'backlogItemId' | 'engineState'> = {
    backlogItemId: link.itemId,
    engineState: {
      ...run.engineState,
      interactiveDev: {
        ...run.engineState?.interactiveDev,
        ...(initialContext ? { initialContext } : {}),
      },
    },
  };
  if (options.awaitPersist) {
    Object.assign(run, linkedState);
    run.updatedAt = new Date().toISOString();
    // A read since creation can share this millisecond: advance the revision as updateRun does.
    publishRunResources(captureRunResources(run));
    await persistRunNow(run, 'create-soft-link');
    return run;
  }
  return updateRun(run.id, linkedState);
}

function applyCreateRuntimeFlags(runId: string, params: RunCreateParams): void {
  // Set runtime flags (not persisted)
  if (params.skipPrepare) {
    setRunFlags(runId, { skipPrepare: true });
  }
  if (params.nudgeReuse) {
    // nudgeReuse implies skipPrepare — the worker is mid-task with deps + branch already
    // loaded. Setting both flags keeps the run-engine's existing skipPrepare branch in
    // PREPARE happy and lets DISPATCH route through nudgeDispatch instead of dispatchExecute.
    setRunFlags(runId, { nudgeReuse: true, skipPrepare: true });
  }
  if (params.freshReuse) {
    // freshReuse does NOT imply skipPrepare — the whole point is "kill the prior worker,
    // then run a normal PREPARE". FIND_SLOT honors the flag by tearing down the prior
    // worker (terminalize prior Run + kill the runner process) BEFORE PREPARE runs, so the
    // worktree is quiescent when git reset / dependency install begin.
    setRunFlags(runId, { freshReuse: true });
  }
}

async function runCreateWithSources(
  params: RunCreateParams,
  emit: RunEmit,
  options: RunCreateInternalOptions,
  preparedPlan?: RunCreationPlan,
): Promise<RunCreateResult> {
  const dispatchRequest = captureRunCreationRequest(options.sourceCallerRequest ?? params);
  const expectedQa = options.expectedQa ? structuredClone(options.expectedQa) : undefined;
  const plan = preparedPlan ?? (await planRunCreation(params, options));
  // Checked once, on what the caller asked for: planning covers one slot, and the run may move
  // later. A start ref the policy refuses asks no host; eval.trial.start checked its own run.
  if (!options.nativeCoverageAdmitted && normalizeStartRefRequest(plan.params))
    await assertPinnedRunNativeCoverage(params, {
      callerRequest: options.sourceCallerRequest,
      machines: machineSources(params.project, options),
    });
  params = { ...plan.params, ...(preparedPlan ? { slotId: params.slotId } : {}) };
  // Read once, after the planner's local checks; the planner also runs per
  // candidate slot and on source replans.
  const ticketData = await jiraTicketDataForCreate(params);
  if (ticketData !== params.ticketData) params = { ...params, ticketData };
  const transportDefault = await transportDefaultForCreate(params, plan, options);
  if (params.replaceFailed) {
    // Archive only once the normalized create is planned, read, admitted, and every refusal the
    // record build can raise (field boundaries such as domain) has passed on the same inputs.
    if (plan.workspaceAdmission) assertReviewWorkspaceAdmitted(plan.workspaceAdmission);
    assertExpectedQaSelection(plan.reviewQa, expectedQa);
    assertRunCreatable(params, recordOptions(plan, options, dispatchRequest, transportDefault));
    await archiveFailedRunsForReplace(params, emit);
  }
  const createRecord = (): Run =>
    createRunRecordFromPlan(params, plan, options, dispatchRequest, expectedQa, transportDefault);
  let run = options.sourceCreationSeal
    ? await options.sourceCreationSeal(createRecord)
    : createRecord();
  if (options.awaitPersist) {
    // Durable queue stamp before run file: crash between these two still leaves
    // a stamped row that restart drops against the Run (live or terminal).
    await options.durableStamp?.(run);
    // Queue claim handoff: ensure the run file (including template snapshot) is
    // on disk before the caller drops the queue row.
    await persistRunNow(run, 'create-queue-handoff');
  }
  if (options.sourceCreationRunId) {
    if (!options.awaitPersist) await persistRunNow(run, 'source-selected-create');
    const { completeRunSourceCreation } = await import('../../sources/runtime.js');
    await completeRunSourceCreation(run.id);
  }
  // Soft-link AFTER durable queue handoff so backlog mutation/persist cannot
  // sit between afterCreateSync and durableStamp (crash would leave the queue
  // row's runId in memory only). Queue-claimed creates already pass
  // backlogItemId and link via markBacklogRunStarted — skip those.
  // On awaitPersist a second run-file write stamps backlogItemId after handoff.
  if (!params.backlogItemId) {
    run = await softLinkDirectRunToBacklog(run, options);
  }
  // The pipeline refreshes links only when it fetches the ticket itself, so a
  // ticket the caller supplied would otherwise show no link until completion.
  await refreshRunLinks(run.id);
  run = getRun(run.id) ?? run;
  applyCreateRuntimeFlags(run.id, params);
  emit(Events.RUN_CREATED, { run });
  if (
    process.env.NODE_TEST_CONTEXT === '1' &&
    process.env.FARMSLOT_DISABLE_RUN_ENGINE_START === '1'
  ) {
    return { run };
  }
  // Fire-and-forget: engine drives the run through its lifecycle
  startRun(run.id).catch((err) => {
    console.error(`[run-engine] run ${run.id.slice(0, 8)} failed: ${(err as Error).message}`);
  });
  return { run };
}

export async function runCreate(
  params: RunCreateParams,
  emit: RunEmit,
  options: RunCreateInternalOptions = {},
): Promise<RunCreateResult> {
  assertValidTicketData(params.ticketData);
  if ('sourceProvenance' in params) throw new Error('Source provenance is gateway-owned');
  assertFarmAdmissionOpen({ project: params.project });
  assertGatewayStorageAvailable();
  return useReviewWorkspaceStorage(
    () =>
      withTaskAdmission(params.taskFile, () =>
        withSourceCreationPlan(params, options, (plan, seal, runId, planning) =>
          runCreateWithSources(
            params,
            emit,
            {
              ...options,
              sourceCreationSeal: seal,
              sourceCreationRunId: runId,
              sourceCreationPins: planning?.sourceCreationPins,
            },
            plan,
          ),
        ),
      ),
    options.storageWaitMs,
  );
}
