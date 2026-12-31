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
import { assertCheckoutSettled, withCheckoutFence } from '../../run-lifecycle/lead-close-fence.js';
import { withRunTransition } from '../../run-lifecycle/transition-coordinator.js';
import { getRun, persistRunNow } from '../../runs/store.js';
import { assertOwnNativeRun } from '../../security/native-worker-owner.js';

import type { RunEmit } from './create-types.js';
import {
  assertStillHeld,
  type LeadCheckout,
  type LeadCheckoutEnd,
  readLeadCheckout,
  sameWork,
  settleCheckout,
  unrecordedWork,
  verifyPublication,
  writeCheckoutDiff,
  writeStagedDiff,
} from './lead-checkout.js';

const PATCH = 'artifacts/uncommitted.patch';
const STAGED_PATCH = 'artifacts/staged.patch';
const FINAL_DIFF = 'artifacts/final.diff';
const LISTED_FILES = 50;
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
  const { close: earlier, closeIntent } = leadDrivenState(run) ?? {};
  // What an earlier attempt settled on before it stopped the worker, or before it stopped itself.
  const chosen = earlier ?? closeIntent;
  if (earlier?.closedAt)
    return { ok: true, run, close: { ...earlier, closedAt: earlier.closedAt } };
  if (earlier && leadCloseEndedRun(run)) return finishClose(run.id, earlier, emit);
  if (isTerminalRunStatus(run.status)) return { ok: false, reason: `Run is already ${run.status}` };
  if (!run.slotId || !leadDrivenBinding(run))
    return { ok: false, reason: 'The worker has not started; cancel the run instead' };

  const { resolveInteractiveDevPrRef, runInteractiveDevResolve } =
    await import('./interactive-dev.js');
  let prRef = chosen?.prRef;
  if (params.prRef?.trim()) {
    // Named once, while the worker still lives: a later lookup could fail or find another PR.
    try {
      prRef = (await resolveInteractiveDevPrRef(run, params.prRef.trim())).ref;
    } catch (error) {
      return { ok: false, reason: `Cannot link ${params.prRef}: ${(error as Error).message}` };
    }
  }
  if (
    chosen &&
    (prRef !== chosen.prRef || (params.unsavedWork ?? chosen.unsavedWork) !== chosen.unsavedWork)
  )
    return {
      ok: false,
      reason: `A close that stopped halfway already chose ${describeChoice(chosen)}. Run it again without flags.`,
    };
  const settled: SettledWork = earlier?.checkoutSettled
    ? { ok: true, record: earlier }
    : await withRunTransition(run.id, () =>
        withCheckoutFence(run, (token) =>
          earlier
            ? resumeClose(run, earlier, token)
            : settleWork(run, closeIntent ?? { unsavedWork: params.unsavedWork, prRef }, token),
        ),
      );
  if (!settled.ok) return settled;
  // A gateway that died, or a check that failed, right after the cleanup can leave the fence up.
  await assertCheckoutSettled(run.slotId, run.id);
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
type CloseIntent = NonNullable<LeadDrivenRunState['closeIntent']>;
type CloseChoice = Pick<CloseIntent, 'prRef' | 'unsavedWork'> & Partial<CloseIntent>;
type RecordedClose = NonNullable<LeadDrivenRunState['close']>;
type SettledWork = { ok: true; record: PendingClose } | Extract<RunCloseResult, { ok: false }>;

const describeChoice = ({ unsavedWork, prRef }: CloseChoice) =>
  [unsavedWork ? `--${unsavedWork}` : 'to lose nothing', ...(prRef ? [`--pr ${prRef}`] : [])].join(
    ' with ',
  );

async function finishClose(
  runId: string,
  record: PendingClose,
  emit: RunEmit,
): Promise<RunCloseResult> {
  const {
    workTree: _work,
    indexTree: _index,
    targetSha: _target,
    checkoutSettled: _settled,
    ...kept
  }: RecordedClose = record;
  const close = { ...kept, closedAt: new Date().toISOString() };
  const closed = recordClose(runId, close);
  await persistRunNow(closed, 'lead closed the run');
  if (record.outcome === 'no-pr') await returnCheckoutToIdle(closed, emit);
  return { ok: true, run: getRun(runId) ?? closed, close };
}

function recordClose(runId: string, close: RecordedClose): Run {
  const updated = updateLeadState(runId, (state) => ({ ...state, close }));
  if (!updated) throw new Error('Run changed while closing');
  return updated;
}

/**
 * From here only the close moves the run: its engine would take a stopped worker for a finished one.
 * `intent` is on disk before the worker stops, so a retry needs no flags and drops no PR.
 */
async function stopWorker(run: Run, intent?: CloseIntent): Promise<void> {
  const started = updateLeadState(run.id, (state) => ({
    ...state,
    ...(intent ? { closeIntent: intent } : {}),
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

/** An interrupted close already asked and got its answer about these files. */
function recordedIntent(choice: CloseChoice): CloseIntent | undefined {
  const { headSha, workTree, indexTree } = choice;
  return headSha && workTree && indexTree ? { ...choice, headSha, workTree, indexTree } : undefined;
}

/**
 * Ignored files can hold credentials, so a close neither saves nor deletes them. It refuses while it
 * would leave one without its ignore rule, where the next cleanup of the checkout deletes it.
 */
function ignoredFilesRefusal(checkout: LeadCheckout, end: LeadCheckoutEnd) {
  const { hidden, defaultBranch } = checkout;
  if (!hidden.length) return undefined;
  const more = hidden.length - LISTED_FILES;
  const named = [...hidden.slice(0, LISTED_FILES), ...(more > 0 ? [`and ${more} more`] : [])];
  const home = end === 'default' ? `origin/${defaultBranch}` : "the run's branch";
  return {
    ok: false as const,
    reason: `Closing would take away the ignore rule of these paths, or write over them. A close saves and deletes no ignored files, so the checkout was left as it is. Move or delete them, or get the rule onto ${home}, then close again:\n${named.map((file) => `  ${file}`).join('\n')}`,
  };
}

/** Decides, stops the worker, saves what was asked for, and only then changes the checkout. */
async function settleWork(run: Run, choice: CloseChoice, token: string): Promise<SettledWork> {
  const { prRef } = choice;
  const end: LeadCheckoutEnd = prRef ? 'branch' : 'default';
  const read = async () => verifyPublication(await readLeadCheckout(run, end), run.id);
  let intent = recordedIntent(choice);
  if (!intent) {
    const seen = await read();
    const refusal = ignoredFilesRefusal(seen, end);
    if (refusal) return refusal;
    const { files, commits, ...before } = seen;
    const asked = decideLeadClose(
      { files, commits, ...before },
      choice.unsavedWork,
      Boolean(prRef),
    );
    if (!asked.close) return { ok: false, reason: asked.reason, unsaved: { files, commits } };
    const { headSha, branch, workTree, indexTree } = before;
    intent = { ...choice, headSha, branch, workTree, indexTree };
  }

  await stopWorker(run, intent);
  // The worker could still write until it stopped. Nobody decided about that work, and nobody can
  // ask the worker for it any more, so it is kept.
  const checkout = await read();
  const refusal = ignoredFilesRefusal(checkout, end);
  if (refusal) return refusal;
  const late = intent.unsavedWork === 'discard' && !sameWork(intent, checkout);
  let unsavedWork = late ? 'keep' : intent.unsavedWork;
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
  const record: RecordedClose = {
    workTree: checkout.workTree,
    indexTree: checkout.indexTree,
    ...(checkout.targetSha ? { targetSha: checkout.targetSha } : {}),
    ...(await saveEvidence(run, checkout, decision.savePatch)),
    outcome: prRef ? 'pr' : 'no-pr',
    ...(prRef ? { prRef } : {}),
    ...(unsavedWork ? { unsavedWork } : {}),
    ...(branch ? { branch } : {}),
    headSha: checkout.headSha,
    ...(decision.discardsCommits ? { discardedSha: checkout.headSha } : {}),
    branchKept: decision.keepBranch && Boolean(branch),
    ...(unsavedWork === 'discard' && checkout.files.length
      ? {
          discardedFiles: {
            count: checkout.files.length,
            paths: checkout.files.slice(0, LISTED_FILES),
          },
        }
      : {}),
  };
  await persistRunNow(recordClose(run.id, record), 'lead close before the checkout changes');
  return applyClose(run, checkout, record, token);
}

/** Carries out what an interrupted close recorded. It never decides or saves again. */
async function resumeClose(run: Run, record: RecordedClose, token: string): Promise<SettledWork> {
  await stopWorker(run);
  const end = record.outcome === 'pr' ? 'branch' : 'default';
  const checkout = await readLeadCheckout(run, end, record.targetSha);
  const newer = await unrecordedWork(checkout, record);
  if (!newer || newer.length) {
    const where = newer ? `: ${newer.slice(0, LISTED_FILES).join(', ')}` : '';
    return {
      ok: false,
      reason: `The checkout changed after the close stopped halfway${where}. Look at ${checkout.vars.remoteRepo} on ${run.slotId}, save what matters, and clean it before closing again.`,
      unsaved: { files: checkout.files, commits: checkout.commits },
    };
  }
  const refusal = ignoredFilesRefusal(checkout, end);
  if (refusal) return refusal;
  return applyClose(run, checkout, record, token);
}

async function applyClose(
  run: Run,
  checkout: LeadCheckout,
  record: RecordedClose,
  token: string,
): Promise<SettledWork> {
  const { branch, branchKept, headSha, outcome } = record;
  await assertStillHeld(run, checkout);
  const detached = checkout.headSha === headSha && !checkout.branch;
  await settleCheckout(
    checkout,
    token,
    // A linked PR keeps working on its branch.
    outcome === 'pr'
      ? undefined
      : {
          ...(branch && branchKept && detached ? { keepAs: branch } : {}),
          ...(branch && headSha && !branchKept ? { deleteBranch: { name: branch, headSha } } : {}),
        },
  );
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
  const { headTree, workTree, indexTree } = checkout;
  // One patch cannot hold two versions: what is staged can differ from the commit and the files.
  const saveStaged = savePatch && ![headTree, workTree].includes(indexTree);
  const saveFiles = savePatch && workTree !== headTree;
  if (saveFiles) await writeCheckoutDiff(checkout, 'HEAD', inCheckout(PATCH));
  if (saveStaged) await writeStagedDiff(checkout, inCheckout(STAGED_PATCH));
  const baseline = run.worktreeHeadAtDispatch;
  if (baseline) await writeCheckoutDiff(checkout, baseline, inCheckout(FINAL_DIFF));
  await captureRunDiffArtifacts(run, { forceRecapture: true });
  await captureRunOutput(run.id, true, true);
  await extractAndPersistSessionCost(run.id);
  // The files are about to go: their patches must be off the checkout first.
  const patches = [...(saveFiles ? [PATCH] : []), ...(saveStaged ? [STAGED_PATCH] : [])];
  for (const patch of patches)
    if (!statSync(path.join(taskDir, patch), { throwIfNoEntry: false })?.size)
      throw new Error(`${patch} was not copied to ${taskDir}; the files are untouched`);
  return {
    ...(saveFiles ? { patchPath: PATCH } : {}),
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
