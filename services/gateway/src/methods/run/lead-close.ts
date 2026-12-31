// ADR-088: `run.close` ends a lead-driven run without losing work nobody decided about.
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

import {
  isTerminalRunStatus,
  type LeadDrivenRunState,
  leadDrivenState,
  type Run,
  type RunCloseParams,
  type RunCloseRecord,
  type RunCloseResult,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../../core/method-error.js';
import {
  leadDrivenBinding,
  retireLeadDrivenWorker,
  updateLeadState,
} from '../../native-control/lead-driven-worker.js';
import { decideLeadClose } from '../../run-engine/lead-close-decision.js';
import { leadCloseEndedRun } from '../../run-engine/lead-driven-state.js';
import { bumpRunGeneration, cancelRunEngine } from '../../run-engine/orchestrator.js';
import { withRunTransition } from '../../run-lifecycle/transition-coordinator.js';
import { getRun, persistRunNow } from '../../runs/store.js';
import { assertOwnNativeRun } from '../../security/native-worker-owner.js';

import type { RunEmit } from './create-types.js';
import {
  assertStillHeld,
  dropUncommittedFiles,
  type LeadCheckout,
  leaveRunBranch,
  readLeadCheckout,
  verifyPublication,
  writeCheckoutDiff,
  writeStagedDiff,
} from './lead-checkout.js';

const PATCH = 'artifacts/uncommitted.patch';
const STAGED_PATCH = 'artifacts/staged.patch';
const FINAL_DIFF = 'artifacts/final.diff';
const closing = new Map<string, Promise<RunCloseResult>>();

function closable(runId: string): Run {
  const run = getRun(runId);
  if (!run) throw new GatewayMethodError('NOT_FOUND', `Run not found: ${runId}`);
  assertOwnNativeRun(run);
  if (!leadDrivenState(run))
    throw new GatewayMethodError(
      'INVALID_STATE',
      `Run ${runId.slice(0, 8)} is not lead-driven; use \`farmslot run resolve-interactive\``,
    );
  return run;
}

/** A second call joins the first, and a call after it returns the same record. */
export async function runClose(params: RunCloseParams, emit: RunEmit): Promise<RunCloseResult> {
  if (params.unsavedWork && !['keep', 'discard'].includes(params.unsavedWork))
    throw new GatewayMethodError('INVALID_PARAMS', 'unsavedWork must be keep or discard');
  closable(params.runId);
  const active = closing.get(params.runId);
  if (active) return active;
  const close = closeRun(params, emit).finally(() => closing.delete(params.runId));
  closing.set(params.runId, close);
  return close;
}

async function closeRun(params: RunCloseParams, emit: RunEmit): Promise<RunCloseResult> {
  const run = closable(params.runId);
  const earlier = leadDrivenState(run)?.close;
  if (earlier?.closedAt)
    return { ok: true, run, close: { ...earlier, closedAt: earlier.closedAt } };
  const prRef = params.prRef?.trim() || earlier?.prRef;
  if (earlier) {
    if (
      prRef !== earlier.prRef ||
      (params.unsavedWork ?? earlier.unsavedWork) !== earlier.unsavedWork
    )
      return {
        ok: false,
        reason: `A close that stopped halfway already chose ${describeChoice(earlier)}. Run it again without flags.`,
      };
    if (leadCloseEndedRun(run)) return finishClose(run.id, earlier, emit);
  }
  if (isTerminalRunStatus(run.status)) return { ok: false, reason: `Run is already ${run.status}` };
  if (!run.slotId || !leadDrivenBinding(run))
    return { ok: false, reason: 'The worker has not started; cancel the run instead' };

  const { resolveInteractiveDevPrRef, runInteractiveDevResolve } =
    await import('./interactive-dev.js');
  if (prRef) {
    // Refused while the worker still lives, not after it stopped.
    try {
      await resolveInteractiveDevPrRef(run, prRef);
    } catch (error) {
      return { ok: false, reason: `Cannot link ${prRef}: ${(error as Error).message}` };
    }
  }
  const settled: SettledWork = earlier?.checkoutSettled
    ? { ok: true, record: earlier }
    : await withRunTransition(run.id, () =>
        earlier ? resumeClose(run, earlier) : settleWork(run, params, prRef),
      );
  if (!settled.ok) return settled;
  const resolved = await runInteractiveDevResolve(
    prRef
      ? { runId: run.id, action: 'link-pr-and-ci-watch', prRef, reason: `Closed with ${prRef}` }
      : { runId: run.id, action: 'done-no-pr', reason: 'Closed by its lead' },
    emit,
    { byLeadClose: true },
  );
  if (!resolved.ok) return { ok: false, reason: resolved.reason };
  return finishClose(run.id, settled.record, emit);
}

type PendingClose = Omit<RunCloseRecord, 'closedAt'>;
type SettledWork = { ok: true; record: PendingClose } | Extract<RunCloseResult, { ok: false }>;

const describeChoice = ({ unsavedWork, prRef }: PendingClose) =>
  [unsavedWork ? `--${unsavedWork}` : 'to lose nothing', ...(prRef ? [`--pr ${prRef}`] : [])].join(
    ' with ',
  );

async function finishClose(
  runId: string,
  record: PendingClose,
  emit: RunEmit,
): Promise<RunCloseResult> {
  const close = { ...record, closedAt: new Date().toISOString() };
  const closed = recordClose(runId, close);
  await persistRunNow(closed, 'lead closed the run');
  if (record.outcome === 'no-pr') await returnCheckoutToIdle(closed, emit);
  return { ok: true, run: getRun(runId) ?? closed, close };
}

function recordClose(runId: string, close: NonNullable<LeadDrivenRunState['close']>): Run {
  const updated = updateLeadState(runId, (state) => ({ ...state, close }));
  if (!updated) throw new Error('Run changed while closing');
  return updated;
}

/** From here only the close moves the run: its engine would take a stopped worker for a finished one. */
async function stopWorker(run: Run): Promise<void> {
  const started = updateLeadState(run.id, (state) => ({
    ...state,
    closeStartedAt: state.closeStartedAt ?? new Date().toISOString(),
  }));
  if (!started) throw new Error('Run changed while closing');
  cancelRunEngine(run.id);
  bumpRunGeneration(run.id);
  await persistRunNow(getRun(run.id) ?? started, 'lead close stops the worker');
  retireLeadDrivenWorker(run);
  const { cancelNativeRunWorkers } = await import('../../runners/native/worker.js');
  await cancelNativeRunWorkers(run.id);
}

/** Decides, stops the worker, saves what was asked for, and only then changes the checkout. */
async function settleWork(
  run: Run,
  params: RunCloseParams,
  prRef: string | undefined,
): Promise<SettledWork> {
  const read = async () => verifyPublication(await readLeadCheckout(run), run.id);
  const before = await read();
  const asked = decideLeadClose(before, params.unsavedWork, Boolean(prRef));
  if (!asked.close)
    return {
      ok: false,
      reason: asked.reason,
      unsaved: { files: before.files, commits: before.commits },
    };

  await stopWorker(run);
  // The worker could still write until it stopped. Nobody decided about that work, and nobody can
  // ask the worker for it any more, so it is kept.
  const checkout = await read();
  let unsavedWork = params.unsavedWork;
  let decision = decideLeadClose(checkout, unsavedWork, Boolean(prRef));
  if (!decision.close) {
    unsavedWork = 'keep';
    decision = decideLeadClose(checkout, unsavedWork, Boolean(prRef));
  }
  if (!decision.close) throw new Error(decision.reason);

  // Commits made on no branch need a name to survive.
  const keepAs =
    decision.keepBranch && !checkout.branch && checkout.commits.length
      ? `run/${run.id.slice(0, 8)}`
      : undefined;
  const branch = checkout.branch ?? keepAs;
  const record: PendingClose = {
    ...(await saveEvidence(run, checkout, decision.savePatch)),
    outcome: prRef ? 'pr' : 'no-pr',
    ...(prRef ? { prRef } : {}),
    ...(unsavedWork ? { unsavedWork } : {}),
    ...(branch ? { branch } : {}),
    headSha: checkout.headSha,
    ...(decision.discardsCommits ? { discardedSha: checkout.headSha } : {}),
    branchKept: decision.keepBranch && Boolean(branch),
  };
  await persistRunNow(recordClose(run.id, record), 'lead close before the checkout changes');
  return applyClose(run, checkout, record);
}

/** Carries out what an interrupted close recorded. It never decides again. */
async function resumeClose(run: Run, record: PendingClose): Promise<SettledWork> {
  await stopWorker(run);
  const checkout = await readLeadCheckout(run);
  const left = checkout.headSha !== record.headSha;
  // The recorded choice covers the files of the recorded commit only.
  if (
    left ? checkout.branch || checkout.files.length : checkout.files.length && !record.unsavedWork
  )
    return {
      ok: false,
      reason: `The checkout changed after the close stopped halfway. Look at ${checkout.vars.remoteRepo} on ${run.slotId}, save what matters, and clean it before closing again.`,
      unsaved: { files: checkout.files, commits: checkout.commits },
    };
  const savePatch = record.unsavedWork === 'keep' && checkout.files.length > 0;
  const saved = left ? {} : await saveEvidence(run, checkout, savePatch);
  const resumed = { ...record, ...saved };
  await persistRunNow(recordClose(run.id, resumed), 'lead close resumed');
  return applyClose(run, checkout, resumed);
}

async function applyClose(
  run: Run,
  checkout: LeadCheckout,
  record: PendingClose,
): Promise<SettledWork> {
  const { branch, branchKept, headSha, outcome } = record;
  await assertStillHeld(run, checkout);
  if (checkout.files.length) await dropUncommittedFiles(checkout);
  // A linked PR keeps working on its branch.
  if (outcome !== 'pr') {
    const detached = checkout.headSha === headSha && !checkout.branch;
    await leaveRunBranch(checkout, {
      ...(branch && branchKept && detached ? { keepAs: branch } : {}),
      ...(branch && headSha && !branchKept ? { deleteBranch: { name: branch, headSha } } : {}),
    });
  }
  // Ending the run frees the slot, so a retry must not ask for this checkout again.
  const settled = recordClose(run.id, { ...record, checkoutSettled: true });
  await persistRunNow(settled, 'lead close settled the checkout');
  return { ok: true, record };
}

/** The final diff, usage and artifacts, copied off the checkout while it still has them. */
async function saveEvidence(
  run: Run,
  checkout: LeadCheckout,
  savePatch: boolean,
): Promise<Pick<RunCloseRecord, 'patchPath' | 'stagedPatchPath' | 'finalDiffPath'>> {
  const [
    { captureRunDiffArtifacts },
    { captureRunOutput },
    { extractAndPersistSessionCost },
    { resolveWorkerTaskDir },
  ] = await Promise.all([
    import('../../run-engine/diff-artifacts.js'),
    import('../../run-completion/output.js'),
    import('../../run-completion/orchestrator.js'),
    import('../../review/templates.js'),
  ]);
  const taskDir = run.taskFile && path.dirname(run.taskFile);
  const workerTaskDir = await resolveWorkerTaskDir(checkout.vars, run.project, run.taskFile);
  if (!taskDir || !workerTaskDir) throw new Error('The run has no task directory for its evidence');
  const inCheckout = (file: string) =>
    path.posix.join(checkout.vars.remoteRepo, workerTaskDir, file);
  const saveStaged = savePatch && checkout.restaged;
  if (savePatch) await writeCheckoutDiff(checkout, 'HEAD', inCheckout(PATCH));
  if (saveStaged) await writeStagedDiff(checkout, inCheckout(STAGED_PATCH));
  const baseline = run.worktreeHeadAtDispatch;
  if (baseline) await writeCheckoutDiff(checkout, baseline, inCheckout(FINAL_DIFF));
  await captureRunDiffArtifacts(run, { forceRecapture: true });
  await captureRunOutput(run.id, true, true);
  await extractAndPersistSessionCost(run.id);
  // The files are about to go: their patches must be off the checkout first.
  const patches = [...(savePatch ? [PATCH] : []), ...(saveStaged ? [STAGED_PATCH] : [])];
  for (const patch of patches)
    if (!statSync(path.join(taskDir, patch), { throwIfNoEntry: false })?.size)
      throw new Error(`${patch} was not copied to ${taskDir}; the files are untouched`);
  return {
    ...(savePatch ? { patchPath: PATCH } : {}),
    ...(saveStaged ? { stagedPatchPath: STAGED_PATCH } : {}),
    ...(existsSync(path.join(taskDir, FINAL_DIFF)) ? { finalDiffPath: FINAL_DIFF } : {}),
  };
}

/** The run is over either way; a checkout that could not be reset says so on the run. */
async function returnCheckoutToIdle(run: Run, emit: RunEmit): Promise<void> {
  if (!run.slotId) return;
  const [{ readSlotRow }, { reuseSafeIdleSlot }, { recordSlotTeardownSkipped }] = await Promise.all(
    [
      import('../../core/index.js'),
      import('../../run-lifecycle/safe-idle-slot.js'),
      import('../../run-lifecycle/slot-teardown.js'),
    ],
  );
  const row = await readSlotRow(run.slotId);
  if (!row || row.current_run_id || row.cleanup_run_id || row.handoff_run_id) return;
  const result = await reuseSafeIdleSlot(run.slotId, emit, {
    epoch: Number(row.slot_epoch) || 0,
    runId: null,
    recordRunId: run.id,
  });
  if (result.kind !== 'ready')
    await recordSlotTeardownSkipped(run, `Checkout retained: ${result.reason}`);
}
