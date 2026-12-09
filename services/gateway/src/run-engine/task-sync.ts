import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';

import { HANDOFF_INPUT, readTaskProvenance } from '@farmslot/agent-runtime';
import { DEFAULT_TASK_DIR, type Run, type TemplateProvenance } from '@farmslot/protocol';

import { loadSlotVars, resolveProjectTaskDirName, type SlotVars } from '../core/config.js';
import { isLocal } from '../core/index.js';
import {
  slotDeletePath,
  slotFileExists,
  slotMkdir,
  slotReadFileIfExists,
  slotWriteFiles,
} from '../core/slot-io.js';
import { RSYNC_SSH_SHELL_OPTION, SSH_CONNECT_SHELL_OPTIONS } from '../core/ssh-options.js';
import { ownsRunTaskWrite, readSlotRow, SLOT_PHASE_RELEASING } from '../core/state.js';
import { shellQuote } from '../core/tmux.js';
import { auditBlindTrialTask } from '../evals/blind-trial.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import { copyTaskThroughNodeLink } from '../fleet/node-link-task-copy.js';
import { runTaskTransfer } from '../host-services/task-transfer.js';
import {
  invalidateArtifactTextCache,
  invalidateLiveRecipeContextMemo,
} from '../live-recipe/context.js';
import { withSlotSnapshotWriteFenceLock } from '../review/snapshot-write-fence.js';
import {
  readRetainedTaskReceipt,
  restoreRetainedTaskArtifacts,
} from '../run-completion/restore-task-artifacts.js';
import { getRun, persistRunNow, updateRun } from '../runs/store.js';
import { initializeExistingTaskRuntime, readTaskHandoff } from '../tasks/existing-runtime.js';
import { verifyHostedTaskOnSlot } from '../tasks/hosted-task-init.js';
import { assertRetainedTaskCheckout } from '../tasks/retained-checkout.js';
import {
  CHECKLIST_MARKER_INPUT,
  copyPreparedTaskRootSidecars,
  TASK_ROOT_SIDECARS,
} from '../tasks/sidecars.js';
import { initializeWrittenTask, TASK_INIT_INPUT } from '../tasks/writer.js';

import { loadProjectVarsOrNull } from './project-vars.js';
import { workerTaskDirectory } from './worker-task-dir.js';

function restoreMarkerPath(workerTaskDir: string): string {
  return path.posix.join(
    path.posix.dirname(workerTaskDir),
    `.restore-${path.posix.basename(workerTaskDir)}.json`,
  );
}

interface VerifiedRestoreDestination {
  slotVars: SlotVars;
  workerTaskAbs: string;
  taskFile: string;
  generation: number;
  slotEpoch?: number;
}

interface TaskCopyOptions {
  slotId?: string;
  /** A reviewer with an existing marker keeps its checklist, signals and frozen inputs. */
  artifactsOnly?: boolean;
  /** Pin-checked destination for restoring a cleaned retained task without TOCTOU drift. */
  verifiedDestination?: VerifiedRestoreDestination;
}

async function assertVerifiedRestoreOwner(
  runId: string,
  destination: VerifiedRestoreDestination,
): Promise<void> {
  const latest = getRun(runId);
  if (
    !latest ||
    latest.taskFile !== destination.taskFile ||
    latest.slotId !== destination.slotVars.slotId ||
    (latest.engineState?.generation ?? 0) !== destination.generation
  )
    throw new Error(
      `Retained task restore aborted: run ${runId} changed before staging to ${destination.slotVars.slotId}`,
    );
  const row = await readSlotRow(destination.slotVars.slotId);
  if (
    !ownsRunTaskWrite(row, runId) ||
    row?.phase === SLOT_PHASE_RELEASING ||
    Boolean(row?.cleanup_run_id) ||
    (destination.slotEpoch !== undefined && Number(row?.slot_epoch) !== destination.slotEpoch)
  )
    throw new Error(
      `Retained task restore aborted: run ${runId} no longer owns ${destination.slotVars.slotId}`,
    );
}

async function fenceRestoreOwner(
  runId: string,
  destination?: VerifiedRestoreDestination,
): Promise<void> {
  if (destination) await assertVerifiedRestoreOwner(runId, destination);
}

async function resolveCopyTarget(
  run: Run,
  options: TaskCopyOptions,
): Promise<{ vars: SlotVars; taskDir: string; workerTaskAbs: string }> {
  const { slotId, verifiedDestination } = options;
  if (verifiedDestination) await assertVerifiedRestoreOwner(run.id, verifiedDestination);
  const vars = verifiedDestination?.slotVars ?? (await loadSlotVars(slotId ?? run.slotId!));
  await restoreRetainedTaskArtifacts(run);
  const taskDir = path.dirname(run.taskFile!);
  await auditBlindTrialTask(run, taskDir);
  if (verifiedDestination) {
    await assertVerifiedRestoreOwner(run.id, verifiedDestination);
    return { vars, taskDir, workerTaskAbs: verifiedDestination.workerTaskAbs };
  }
  const pv = await loadProjectVarsOrNull(run.project, 'run recovery', run.id);
  const taskDirName = pv ? resolveProjectTaskDirName(pv.projectJson) : DEFAULT_TASK_DIR;
  return {
    vars,
    taskDir,
    workerTaskAbs: workerTaskDirectory(run.taskFile!, vars.remoteRepo, taskDirName),
  };
}

export async function copyTaskFilesToSlot(
  runId: string,
  options: TaskCopyOptions = {},
): Promise<void> {
  const { slotId, artifactsOnly, verifiedDestination } = options;
  const run = getRun(runId);
  if (!run?.taskFile || !(verifiedDestination?.slotVars.slotId ?? slotId ?? run.slotId)) return;

  try {
    const { vars, taskDir, workerTaskAbs } = await resolveCopyTarget(run, options);

    const linked = usesNodeLink(vars.machine);
    if (linked) {
      await copyTaskThroughNodeLink(run, vars, taskDir, workerTaskAbs, artifactsOnly);
    } else if (isLocal(vars.host, vars.machine)) {
      await mkdir(workerTaskAbs, { recursive: true });
      if (!artifactsOnly) await copyFile(run.taskFile, path.join(workerTaskAbs, 'TASK.md'));
      for (const subdir of artifactsOnly ? ['artifacts'] : ['assets', 'inputs', 'artifacts']) {
        const localDir = path.join(taskDir, subdir);
        if (existsSync(localDir)) {
          // Forward task sync intentionally includes the full prepared artifact
          // tree; WORKER_ARTIFACT_COPY_RELATIVE_EXCLUDES only applies to
          // worker-to-gateway release copies where gateway-owned outputs must
          // not be overwritten.
          await cp(localDir, path.join(workerTaskAbs, subdir), {
            recursive: true,
            ...(subdir === 'artifacts' ? { force: false, errorOnExist: false } : {}),
          });
        }
      }
      console.log(`[run-engine] copied task files to ${workerTaskAbs}`);
    } else {
      const sshTarget = vars.sshTarget;
      const mkdirRes = await runTaskTransfer(
        `ssh ${SSH_CONNECT_SHELL_OPTIONS} ${shellQuote(sshTarget)} ${shellQuote(`mkdir -p ${shellQuote(workerTaskAbs)}`)}`,
      );
      if (mkdirRes.exitCode !== 0) {
        throw new Error(
          `ssh mkdir ${workerTaskAbs} failed: ${mkdirRes.stderr.trim() || mkdirRes.stdout.trim() || `exit ${mkdirRes.exitCode}`}`,
        );
      }
      if (!artifactsOnly) {
        const scpRes = await runTaskTransfer(
          `scp -q ${SSH_CONNECT_SHELL_OPTIONS} ${shellQuote(run.taskFile)} ${shellQuote(`${sshTarget}:${workerTaskAbs}/TASK.md`)}`,
        );
        if (scpRes.exitCode !== 0) {
          throw new Error(
            `scp TASK.md to ${sshTarget}:${workerTaskAbs} failed: ${scpRes.stderr.trim() || scpRes.stdout.trim() || `exit ${scpRes.exitCode}`}`,
          );
        }
      }
      for (const subdir of artifactsOnly ? ['artifacts'] : ['assets', 'inputs', 'artifacts']) {
        const localDir = path.join(taskDir, subdir);
        if (!existsSync(localDir)) continue;
        // Forward task sync intentionally includes the full prepared artifact
        // tree; WORKER_ARTIFACT_COPY_RELATIVE_EXCLUDES only applies to
        // worker-to-gateway release copies where gateway-owned outputs must
        // not be overwritten.
        const rsyncRes = await runTaskTransfer(
          `rsync -az ${subdir === 'artifacts' ? '--ignore-existing ' : ''}${RSYNC_SSH_SHELL_OPTION} ${shellQuote(`${localDir}/`)} ${shellQuote(`${sshTarget}:${workerTaskAbs}/${subdir}/`)}`,
        );
        if (rsyncRes.exitCode !== 0) {
          throw new Error(
            `rsync ${subdir}/ to ${sshTarget}:${workerTaskAbs} failed: ${rsyncRes.stderr.trim() || rsyncRes.stdout.trim() || `exit ${rsyncRes.exitCode}`}`,
          );
        }
      }
      console.log(`[run-engine] copied task files to ${sshTarget}:${workerTaskAbs}`);
    }
    const transfer = {
      taskDir,
      workerTaskAbs,
      host: vars.host,
      machine: vars.machine,
      sshTarget: vars.sshTarget,
    };
    // A missing marker admits restoration. Publish it only after the prepared
    // inputs, evidence and other sidecars, so a failed copy is retried in full.
    if (!artifactsOnly && !linked) {
      await fenceRestoreOwner(runId, verifiedDestination);
      await copyPreparedTaskRootSidecars({
        ...transfer,
        excludeRelativePaths: [CHECKLIST_MARKER_INPUT],
      });
      await fenceRestoreOwner(runId, verifiedDestination);
      await copyPreparedTaskRootSidecars({
        ...transfer,
        excludeRelativePaths: TASK_ROOT_SIDECARS.filter((file) => file !== CHECKLIST_MARKER_INPUT),
      });
    }
    await fenceRestoreOwner(runId, verifiedDestination);
    // Same rationale as methods/dispatch.ts: we just wrote artifacts/ into the
    // worker task dir. Worker-prefix cache entries warmed before this copy must
    // be dropped so loadLiveRecipeContextForRun re-reads them.
    invalidateArtifactTextCache(path.join(workerTaskAbs, 'artifacts'), run.slotId);
    invalidateLiveRecipeContextMemo(run.id);
  } catch (err) {
    // Push failures must surface — workers depend on inputs/ and assets/ being
    // present, and silent loss leads to opaque downstream failures (missing
    // review-input artifacts, unresolved fixtures). The caller (task
    // initialization in PREPARE or DISPATCH) propagates this as a step failure.
    throw new Error(
      `[run-engine] task file copy to slot failed: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

async function readTemplateProvenanceForTask(
  taskFilePath: string,
): Promise<TemplateProvenance | null> {
  const taskDir = path.dirname(taskFilePath);
  const provenance = readTaskProvenance(taskDir);
  if (!provenance?.templateProvenance) return null;
  const parsed = {
    ...provenance.templateProvenance,
    ...(provenance.executionTemplate ? { executionTemplate: provenance.executionTemplate } : {}),
  } as TemplateProvenance;
  if (parsed.kind !== 'task-template' || typeof parsed.contentHash !== 'string') {
    throw new Error(`Invalid template provenance in ${path.join(taskDir, HANDOFF_INPUT)}`);
  }
  return parsed;
}

async function isInterruptedOwnRestore(
  vars: SlotVars,
  workerTaskDir: string,
  runId: string,
): Promise<boolean> {
  const raw = await slotReadFileIfExists(vars, restoreMarkerPath(workerTaskDir));
  if (raw === null) return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    return (
      typeof parsed === 'object' && parsed !== null && 'runId' in parsed && parsed.runId === runId
    );
  } catch {
    return false;
  }
}

async function verifyInitializedTaskOnSlot(
  run: Run,
  vars: SlotVars,
  workerTaskDir: string,
): Promise<void> {
  const authored = await readTaskHandoff(path.dirname(run.taskFile!));
  if (!authored) throw new Error('Retained task identity is missing its handoff.');
  if (authored.project !== run.project || authored.flow !== run.flowType)
    throw new Error('Existing task handoff belongs to a different project or flow');
  await verifyHostedTaskOnSlot(vars, workerTaskDir);
}

async function assertRestoredTaskMarker(
  vars: SlotVars,
  workerTaskDir: string,
  receiptRaw: string,
): Promise<void> {
  const markerPath = path.posix.join(workerTaskDir, CHECKLIST_MARKER_INPUT);
  const content = await slotReadFileIfExists(vars, markerPath);
  if (content === null || !content.trim()) {
    throw new Error(
      `Retained task restore refused: restored task at ${workerTaskDir} is missing its checklist marker (${CHECKLIST_MARKER_INPUT}).`,
    );
  }
  const parsed: unknown = JSON.parse(receiptRaw);
  const resolvedExecutable =
    typeof parsed === 'object' &&
    parsed !== null &&
    'resolvedExecutable' in parsed &&
    typeof (parsed as { resolvedExecutable?: unknown }).resolvedExecutable === 'string'
      ? (parsed as { resolvedExecutable: string }).resolvedExecutable
      : undefined;
  if (
    resolvedExecutable &&
    content.startsWith('#!/usr/bin/env bash\nset -euo pipefail\nDIR=') &&
    !content.includes(`exec '${resolvedExecutable.replace(/'/g, `'"'"'`)}' task mark "$DIR" "$@"`)
  ) {
    throw new Error(
      `Retained task restore refused: checklist marker (${CHECKLIST_MARKER_INPUT}) does not match the pinned executable.`,
    );
  }
}

async function writeRestoreSentinel(
  vars: SlotVars,
  markerPath: string,
  runId: string,
): Promise<void> {
  const markerDir = path.posix.dirname(markerPath);
  await slotMkdir(vars, markerDir);
  await slotWriteFiles(vars, markerDir, [
    {
      path: path.posix.basename(markerPath),
      content: Buffer.from(JSON.stringify({ runId })).toString('base64'),
      mode: 0o600,
    },
  ]);
}

/**
 * Re-stage this run's own initialized task onto its original slot when a prior
 * release cleaned `<slot>/<task-dir>/<rel>` or an earlier restore stopped
 * mid-copy (recorded by a sibling `.restore-<name>.json` sentinel written
 * before `workerTaskDir` is created and cleared only after verification).
 *
 * Intact slot task directories — including any directory whose `mark` or
 * receipt was removed externally without a restore sentinel — are never
 * overwritten and go straight to node verification.
 */
async function restoreCleanedOwnRetainedTaskToSlot(
  run: Run,
  vars: SlotVars,
  workerTaskDir: string,
  receiptRaw: string,
  emit?: (event: string, payload: unknown) => void,
): Promise<boolean> {
  if (!run.slotId || !run.taskFile) return false;
  const taskDir = path.dirname(run.taskFile);
  const authored = await readTaskHandoff(taskDir);
  if (
    !authored ||
    authored.attemptId !== run.id ||
    authored.project !== run.project ||
    authored.flow !== run.flowType
  )
    return false;
  const row = await readSlotRow(vars.slotId);
  const destination: VerifiedRestoreDestination = {
    slotVars: vars,
    workerTaskAbs: workerTaskDir,
    taskFile: run.taskFile,
    generation: run.engineState?.generation ?? 0,
    slotEpoch: typeof row?.slot_epoch === 'number' ? row.slot_epoch : undefined,
  };
  await assertVerifiedRestoreOwner(run.id, destination);
  await assertRetainedTaskCheckout(run, vars, workerTaskDir, { requireActivePin: true });
  return withSlotSnapshotWriteFenceLock(vars.slotId, async () => {
    await assertVerifiedRestoreOwner(run.id, destination);
    const markerPath = restoreMarkerPath(workerTaskDir);
    if (await slotFileExists(vars, workerTaskDir)) {
      if (!(await isInterruptedOwnRestore(vars, workerTaskDir, run.id))) return false;
      // Clear partial or previously unverified staging before recopying so
      // create-only artifact copies do not preserve truncated files on retry.
      await slotDeletePath(vars, workerTaskDir);
    }
    emit?.('substep', { name: 'task-init', detail: 'Restoring retained task on the slot' });
    await writeRestoreSentinel(vars, markerPath, run.id);
    await copyTaskFilesToSlot(run.id, { verifiedDestination: destination });
    await assertRestoredTaskMarker(vars, workerTaskDir, receiptRaw);
    await verifyInitializedTaskOnSlot(run, vars, workerTaskDir);
    await assertVerifiedRestoreOwner(run.id, destination);
    await slotDeletePath(vars, markerPath);
    return true;
  });
}

async function handleInitializedTask(
  run: Run,
  options: { emit?: (event: string, payload: unknown) => void; onlyPending?: boolean },
): Promise<void> {
  const taskDir = path.dirname(run.taskFile!);
  const hasGatewayReceipt = existsSync(path.join(taskDir, 'artifacts/harness-provenance.json'));
  const hasRetainedBundle = Boolean(run.artifactBundle || run.output?.artifactBundle);
  if (!hasGatewayReceipt && !hasRetainedBundle) return;

  const vars = await loadSlotVars(run.slotId!);
  const pv = await loadProjectVarsOrNull(run.project, 'task restoration', run.id);
  const taskDirName = pv ? resolveProjectTaskDirName(pv.projectJson) : DEFAULT_TASK_DIR;
  const workerTaskDir = workerTaskDirectory(run.taskFile!, vars.remoteRepo, taskDirName);
  const hasSlotDir = await slotFileExists(vars, workerTaskDir);
  const needsRestore = !hasSlotDir || (await isInterruptedOwnRestore(vars, workerTaskDir, run.id));

  if (!needsRestore) {
    // Intact slot directory: keep dispatch and prepare independent of any
    // offline artifact archive, and never overwrite surviving worker files.
    if (options.onlyPending) return;
    if (
      hasGatewayReceipt ||
      (await slotFileExists(
        vars,
        path.posix.join(workerTaskDir, 'artifacts/harness-provenance.json'),
      ))
    )
      await verifyInitializedTaskOnSlot(run, vars, workerTaskDir);
    return;
  }

  const receipt = await readRetainedTaskReceipt(run);
  if (receipt === null) return;
  const restored = await restoreCleanedOwnRetainedTaskToSlot(
    run,
    vars,
    workerTaskDir,
    receipt,
    options.emit,
  );
  if (!restored && !options.onlyPending)
    await verifyInitializedTaskOnSlot(run, vars, workerTaskDir);
}

/**
 * ADR-068 Amendment 7: the node producer imports project tooling from the slot,
 * so a written task initializes only once prepare checked out and installed it.
 * Idempotent: an intact initialized task is verified and never copied again; if
 * a prior release cleaned this run's own slot copy, its pin-verified retained
 * task files are restored to that same checkout before verification.
 */
export async function completeRunTaskInitialization(
  runId: string,
  options: { emit?: (event: string, payload: unknown) => void; onlyPending?: boolean } = {},
): Promise<void> {
  const run = getRun(runId);
  if (!run?.slotId || !run.taskFile) return;
  const taskDir = path.dirname(run.taskFile);
  const marker = run.engineState?.taskInit;
  if (marker?.taskFile !== run.taskFile || marker.status !== 'pending') {
    await handleInitializedTask(run, options);
    return;
  }
  options.emit?.('substep', { name: 'task-init', detail: 'Initializing the task on the slot' });
  if (existsSync(path.join(taskDir, TASK_INIT_INPUT))) await initializeWrittenTask(run);
  else await initializeExistingTaskRuntime(run);
  const templateProvenance = await readTemplateProvenanceForTask(run.taskFile);
  if (templateProvenance)
    updateRun(runId, {
      templateProvenance,
      ...(templateProvenance.executionTemplate
        ? { executionTemplate: templateProvenance.executionTemplate }
        : {}),
    });
  await copyTaskFilesToSlot(runId);
  await persistRunNow(
    updateRun(runId, {
      engineState: {
        ...getRun(runId)!.engineState,
        taskInit: { taskFile: run.taskFile, status: 'initialized' },
      },
    }),
    'task initialized',
  );
  await rm(path.join(taskDir, TASK_INIT_INPUT), { force: true });
}
