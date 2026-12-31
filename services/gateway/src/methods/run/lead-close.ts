// ADR-088: `run.close` ends a lead-driven run without losing work nobody decided about.
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

import {
  isTerminalRunStatus,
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
import { withRunTransition } from '../../run-lifecycle/transition-coordinator.js';
import { getRun, persistRunNow } from '../../runs/store.js';
import { assertNativeRunOwner } from '../../security/native-worker-owner.js';

import type { RunEmit } from './create-types.js';
import {
  dropUncommittedFiles,
  type LeadCheckout,
  leaveRunBranch,
  readLeadCheckout,
  verifyPublication,
  writeCheckoutDiff,
} from './lead-checkout.js';

const PATCH = 'artifacts/uncommitted.patch';
const FINAL_DIFF = 'artifacts/final.diff';
const closing = new Map<string, Promise<RunCloseResult>>();

function closable(runId: string): Run {
  const run = getRun(runId);
  if (!run) throw new GatewayMethodError('NOT_FOUND', `Run not found: ${runId}`);
  assertNativeRunOwner(run);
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
  if (isTerminalRunStatus(run.status)) return { ok: false, reason: `Run is already ${run.status}` };
  if (!run.slotId || !leadDrivenBinding(run))
    return { ok: false, reason: 'The worker has not started; cancel the run instead' };

  const prRef = params.prRef?.trim();
  const settled = await withRunTransition(run.id, () => settleWork(run, params, prRef));
  if (!settled.ok) return settled;
  const { runInteractiveDevResolve } = await import('./interactive-dev.js');
  const resolved = await runInteractiveDevResolve(
    prRef
      ? { runId: run.id, action: 'link-pr-and-ci-watch', prRef, reason: `Closed with ${prRef}` }
      : { runId: run.id, action: 'done-no-pr', reason: 'Closed by its lead' },
    emit,
  );
  if (!resolved.ok) return { ok: false, reason: resolved.reason };
  const close = { ...settled.record, closedAt: new Date().toISOString() };
  const closed = recordClose(run.id, close);
  await persistRunNow(closed, 'lead closed the run');
  if (!prRef) await returnCheckoutToIdle(closed, emit);
  return { ok: true, run: getRun(run.id) ?? closed, close };
}

function recordClose(runId: string, close: PendingClose & { closedAt?: string }): Run {
  const updated = updateLeadState(runId, (state) => ({ ...state, close }));
  if (!updated) throw new Error('Run changed while closing');
  return updated;
}

type PendingClose = Omit<RunCloseRecord, 'closedAt'>;
type SettledWork = { ok: true; record: PendingClose } | Extract<RunCloseResult, { ok: false }>;

/** Decides, stops the worker, saves what was asked for, and only then changes the checkout. */
async function settleWork(
  run: Run,
  params: RunCloseParams,
  prRef: string | undefined,
): Promise<SettledWork> {
  const decide = async () => {
    const checkout = await verifyPublication(await readLeadCheckout(run), run.id);
    return { checkout, decision: decideLeadClose(checkout, params.unsavedWork, Boolean(prRef)) };
  };
  const refusal = ({ checkout }: Awaited<ReturnType<typeof decide>>, reason: string) => ({
    ok: false as const,
    reason,
    unsaved: { files: checkout.files, commits: checkout.commits },
  });
  const before = await decide();
  if (!before.decision.close) return refusal(before, before.decision.reason);

  retireLeadDrivenWorker(run);
  const { cancelNativeRunWorkers } = await import('../../runners/native/worker.js');
  await cancelNativeRunWorkers(run.id);
  // The worker could still write until it stopped; what it left last decides.
  const { checkout, decision } = await decide();
  if (!decision.close)
    return refusal({ checkout, decision }, `The worker stopped with new work. ${decision.reason}`);

  const earlier = leadDrivenState(getRun(run.id))?.close;
  const branch = checkout.branch ?? earlier?.branch;
  // Commits made on no branch need a name to survive.
  const keepAs =
    decision.keepBranch && !branch && checkout.commits.length
      ? `run/${run.id.slice(0, 8)}`
      : undefined;
  const record: PendingClose = {
    ...(await saveEvidence(run, checkout, decision.savePatch, earlier)),
    outcome: prRef ? 'pr' : 'no-pr',
    ...(prRef ? { prRef } : {}),
    ...(params.unsavedWork ? { unsavedWork: params.unsavedWork } : {}),
    ...((branch ?? keepAs) ? { branch: branch ?? keepAs } : {}),
    // A retry after an interrupted close sits on the default branch already.
    headSha: earlier?.headSha ?? checkout.headSha,
    ...(decision.discardsCommits
      ? { discardedSha: checkout.headSha }
      : earlier?.discardedSha
        ? { discardedSha: earlier.discardedSha }
        : {}),
    branchKept: decision.keepBranch && Boolean(branch ?? keepAs),
  };
  await persistRunNow(recordClose(run.id, record), 'lead close before the checkout changes');

  if (checkout.files.length) await dropUncommittedFiles(checkout);
  if (!prRef)
    await leaveRunBranch(checkout, {
      keepAs,
      deleteBranch: decision.keepBranch ? undefined : branch,
    });
  return { ok: true, record };
}

/** The final diff, usage and artifacts, copied off the checkout while it still has them. */
async function saveEvidence(
  run: Run,
  checkout: LeadCheckout,
  savePatch: boolean,
  earlier: PendingClose | undefined,
): Promise<Pick<RunCloseRecord, 'patchPath' | 'finalDiffPath'>> {
  if (earlier?.finalDiffPath)
    return {
      finalDiffPath: earlier.finalDiffPath,
      ...(earlier.patchPath ? { patchPath: earlier.patchPath } : {}),
    };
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
  if (savePatch) await writeCheckoutDiff(checkout, 'HEAD', inCheckout(PATCH));
  const baseline = run.worktreeHeadAtDispatch;
  if (baseline) await writeCheckoutDiff(checkout, baseline, inCheckout(FINAL_DIFF));
  await captureRunDiffArtifacts(run, { forceRecapture: true });
  await captureRunOutput(run.id, true, true);
  await extractAndPersistSessionCost(run.id);
  // The files are about to go: their patch must be off the checkout first.
  if (savePatch && !statSync(path.join(taskDir, PATCH), { throwIfNoEntry: false })?.size)
    throw new Error(`The patch was not copied to ${taskDir}; the files are untouched`);
  return {
    ...(savePatch ? { patchPath: PATCH } : {}),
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
