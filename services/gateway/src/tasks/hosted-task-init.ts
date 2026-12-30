import { randomUUID } from 'node:crypto';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { SelectedExecutionTemplate, TaskInitSpec } from '@farmslot/agent-runtime';
import {
  type ExecutionTemplateReference,
  isExecutionTemplateReference,
  isRecord,
  NodeLinkFailure,
  type Run,
} from '@farmslot/protocol';
import {
  currentProjectSources,
  farmslotRoot,
  sourceExecutionEnvironment,
} from '@farmslot/slot-config';
import {
  runTaskRuntime,
  TASK_RUNTIME_TIMEOUT_MS,
  type TaskRuntimeRequest,
} from '@farmslot/slot-config/task-runtime';

import { assertCleanupCurrent, cleanupSignal, trackCleanupCommand } from '../core/cleanup-scope.js';
import type { SlotVars } from '../core/config.js';
import {
  EXEC_TIMEOUT_EXIT_CODE,
  execOnSlot,
  isLocal,
  localCommandEnvironment,
} from '../core/exec.js';
import { isGatewayShuttingDown } from '../core/gateway-shutdown.js';
import { expandTemplate } from '../core/hooks.js';
import { machineShellEnv, withMachineEnv } from '../core/project-env.js';
import { isShellHomePath } from '../core/remote-paths.js';
import {
  slotDeletePath,
  slotFileExists,
  slotMkdir,
  slotReadFile,
  slotReadFileIfExists,
  slotWriteFiles,
} from '../core/slot-io.js';
import { ownsRunTaskWrite, readSlotRow } from '../core/state.js';
import { shellQuote } from '../core/tmux.js';
import { getNode } from '../fleet/machine-registry.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import { taskRuntimeThroughNodeLink } from '../fleet/node-link-process.js';
import { nodeTaskRuntime } from '../fleet/node-rpc.js';
import { materializeSkillsOverrideOnSlot } from '../host-services/skills-override-placement.js';
import { skillsOverrideEnv } from '../host-services/skills-source-override.js';
import {
  NODE_SUPPORT_FINALIZING_GRACE_MS,
  NodeSupportPendingError,
  pendingDeliveryErrorOf,
  pendingDeliveryErrorOptions,
  recordPendingDeliveryError,
} from '../node-support/delivery-wait.js';
import { resolveRemoteFarmCommand } from '../node-support/remote-command.js';
import { measureManagedOperation } from '../observability/performance.js';
import { runSupersededSince } from '../run-engine/run-generation.js';
import { getRun } from '../runs/store.js';

import { farmslotDirectoryForSlot } from './agent-runtime-script.js';
import type { SelectedTaskLibraries } from './pinned-libraries.js';
import { copyPreparedTaskRootSidecars, copyTaskDirSubdirectories } from './sidecars.js';

const producedTaskFiles = [
  'TASK.md',
  'CHECKLIST.md',
  'mark',
  'inputs/handoff.json',
  'inputs/worker-terminal-contract.json',
  'inputs/bug-input.json',
  'inputs/recipe-binding.json',
  'artifacts/harness-provenance.json',
] as const;

async function hostedTaskRuntime(
  slot: SlotVars,
  action: TaskRuntimeRequest['action'],
  taskPath: string,
  run?: Run,
  assertAdmitted?: () => Promise<void>,
) {
  assertCleanupCurrent();
  const skillsEnv = skillsOverrideEnv(
    run?.skillsSourceOverride &&
      (await materializeSkillsOverrideOnSlot(slot, run.skillsSourceOverride)),
  );
  const effectiveSlot =
    Object.keys(skillsEnv).length > 0
      ? { ...slot, machineEnv: { ...slot.machineEnv, ...skillsEnv } }
      : slot;
  const nodeLink = usesNodeLink(slot.machine);
  const node = getNode(slot.machine);
  const supported = nodeLink
    ? node?.nodeLink?.operations?.includes('task.runtime') === true
    : node?.taskRuntime === 1;
  const local = isLocal(slot.host, slot.machine) && !nodeLink;
  const support = expandTemplate('{{farmslot_dir}}', slot);
  let supportDir = support;
  if (!local) {
    try {
      supportDir = await resolveRemoteFarmCommand(slot, support, {
        budgetMs: TASK_RUNTIME_TIMEOUT_MS[action],
        finalizingGraceMs: NODE_SUPPORT_FINALIZING_GRACE_MS,
        supportRoot: true,
      });
    } catch (error) {
      if (!(error instanceof NodeSupportPendingError)) throw error;
      return recordPendingDeliveryError(
        { exitCode: EXEC_TIMEOUT_EXIT_CODE, stdout: '', stderr: error.message },
        error,
      );
    }
  }
  // Negotiate before execution. A failed runtime call may already have changed task files.
  if (!supported) {
    console.warn(
      `[hosted-task] Node ${slot.machine} does not advertise task.runtime; using CLI for ${action}.`,
    );
    const command = await hostedTaskCommand(
      effectiveSlot,
      action === 'init' ? ['internal', 'task-init', taskPath] : ['task', 'verify', taskPath],
      supportDir,
    );
    await assertAdmitted?.();
    return execOnSlot(slot, command, {
      timeout: TASK_RUNTIME_TIMEOUT_MS[action],
      maxBuffer: 8 * 1024 * 1024,
      noRetry: true,
    });
  }
  const sources = currentProjectSources();
  if (sources) {
    const { verifyExecutionSources } = await import('../sources/runtime.js');
    await verifyExecutionSources(slot.machine, sources.execution ?? sources.materialization);
  }
  await assertAdmitted?.();
  const request: TaskRuntimeRequest = {
    action,
    taskPath,
    supportDir,
    env: {
      ...machineShellEnv(effectiveSlot),
      ...(sources ? sourceExecutionEnvironment(sources) : {}),
      ...(action === 'init' ? { FARMSLOT_TASK_SUPPORT_DIR: supportDir } : {}),
      ...skillsEnv,
    },
  };
  const signal = cleanupSignal();
  if (local)
    return trackCleanupCommand(
      measureManagedOperation('exec', 'node', () =>
        runTaskRuntime(request, farmslotRoot(), localCommandEnvironment(), signal),
      ),
    );
  if (nodeLink)
    return measureManagedOperation('exec', 'node', () =>
      taskRuntimeThroughNodeLink(slot, request, {
        timeout: TASK_RUNTIME_TIMEOUT_MS[action],
        signal,
      }),
    );
  const result = await trackCleanupCommand(
    nodeTaskRuntime(slot.machine, request, TASK_RUNTIME_TIMEOUT_MS[action], signal),
  );
  if (
    !isRecord(result) ||
    typeof result.exitCode !== 'number' ||
    typeof result.stdout !== 'string' ||
    typeof result.stderr !== 'string'
  )
    throw new Error('Node task runtime returned an invalid result.');
  return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
}

export interface HostedTaskInput {
  runner?: string;
  /** An artifact-only scripted command run: the node resolves the command-result contract. */
  scriptedCommand?: true;
  binding: 'project' | 'static';
  task: Omit<TaskInitSpec, 'execution' | 'markCommand' | 'template'>;
  template: SelectedExecutionTemplate;
  /** An eval trial's library selection; an older node refuses the request over the unknown field. */
  recipeLibraries?: SelectedTaskLibraries;
  /** Frozen bytes for an experiment-local template, transported to the task runtime. */
  candidateTemplateMarkdown?: string;
}

/** Keep CLI distribution, node pools and captured project scripts independently selected. */
export async function hostedTaskCommand(
  slot: SlotVars,
  args: readonly string[],
  support: string,
): Promise<string> {
  const farm = await farmslotDirectoryForSlot(slot);
  const supportArg = isShellHomePath(support) ? support : shellQuote(support);
  const script =
    'farm="$1"; support="$2"; shift 2; unset FARMSLOT_ROOT;' +
    (args[0] === 'internal' && args[1] === 'task-init'
      ? ' export FARMSLOT_TASK_SUPPORT_DIR="$support";'
      : '') +
    // An explicit CLI wins, then this instance's installed bin (FARMSLOT_HOME defaults as in
    // farm-paths), its bin dir and the user bin; the checkout resolver runs last, so an older
    // user-bin snapshot never preempts the instance's own CLI.
    ' if [ -z "${FARMSLOT_CLI:-}" ]; then for cli in "${FARMSLOT_HOME:-$HOME/.farmslot}/code/bin/farmslot" ${FARMSLOT_BIN_DIR:+"$FARMSLOT_BIN_DIR/farmslot"} "$HOME/.local/bin/farmslot"; do if [ -x "$cli" ]; then export FARMSLOT_CLI="$cli"; break; fi; done; fi;' +
    ' source "$support/scripts/lib/resolve-farmslot-cli.sh" && exec "$FARMSLOT_CLI" --json "$@"';
  return withMachineEnv(
    `bash -c ${shellQuote(script)} hosted-task ${shellQuote(farm)} ${supportArg} ${args.map(shellQuote).join(' ')}`,
    slot,
  );
}

/** The private request `internal task-init` consumes, refused above its 8 MiB bound. */
export function hostedTaskRequest(slotId: string, input: HostedTaskInput): string {
  const request = JSON.stringify({
    version: 1,
    slotId,
    ...(input.runner === 'scripted' ? { runner: 'scripted' } : {}),
    ...(input.scriptedCommand ? { scriptedCommand: true } : {}),
    binding: input.binding,
    ...(input.recipeLibraries ? { recipeLibraries: input.recipeLibraries } : {}),
    task: input.task,
    template: {
      sourceId: input.template.entry.sourceId,
      id: input.template.entry.id,
      sha256: input.template.entry.sha256,
      selectionReason: input.template.reason,
      ...(input.candidateTemplateMarkdown !== undefined
        ? {
            candidate: {
              relativePath: input.template.entry.relativePath,
              markdown: input.candidateTemplateMarkdown,
            },
          }
        : {}),
    },
    taskDocumentAdditions: input.task.taskDocumentAdditions,
    templateProvenance: input.task.handoff.templateProvenance,
  });
  if (Buffer.byteLength(request) > 8 * 1024 * 1024)
    throw new Error('Hosted task request exceeds 8 MiB.');
  return request;
}

const HOSTED_TASK_INIT_RETRY_DELAYS_MS: readonly number[] = [200, 500, 1_000, 2_000];
const HOSTED_TASK_RETRY_SLEEP_SLICE_MS = 50;

function isRetryablePreAdmissionHostedInitError(error: unknown): boolean {
  return (
    (error instanceof NodeLinkFailure &&
      (error.code === 'CAPACITY' || error.code === 'BACKPRESSURE') &&
      error.details?.admitted === false) ||
    error instanceof NodeSupportPendingError
  );
}

async function isHostedInitRetryStillAdmitted(
  slot: SlotVars,
  run: Run | undefined,
  initialGeneration: number,
  readRun: (id: string) => Run | undefined,
  readSlot: typeof readSlotRow,
): Promise<boolean> {
  if (isGatewayShuttingDown() || cleanupSignal()?.aborted) return false;
  if (!run) return true;
  const latest = readRun(run.id);
  if (runSupersededSince(latest, initialGeneration)) return false;
  if (run.slotId && latest?.slotId !== run.slotId) return false;
  const row = await readSlot(slot.slotId);
  return ownsRunTaskWrite(row, run.id);
}

async function sleepHostedInitRetry(
  delayMs: number,
  checkAdmitted: () => Promise<boolean>,
): Promise<boolean> {
  const deadline = Date.now() + delayMs;
  while (Date.now() < deadline) {
    if (!(await checkAdmitted())) return false;
    const slice = Math.min(HOSTED_TASK_RETRY_SLEEP_SLICE_MS, deadline - Date.now());
    if (slice > 0) await new Promise<void>((resolve) => setTimeout(resolve, slice));
  }
  return checkAdmitted();
}

/**
 * Retry `hostedTaskRuntime('init', ...)` in place on confirmed pre-admission
 * capacity or pending bundle-delivery errors so post-branch-setup PREPARE does
 * not have to re-run branch setup. Revalidates run generation and slot claim
 * (including handoff reservations via `ownsRunTaskWrite`) before every backoff
 * wakeup and right before runtime command admission.
 */
async function hostedTaskInitWithRetry(
  slot: SlotVars,
  requestPath: string,
  run: Run | undefined,
  options?: {
    retryDelaysMs?: readonly number[];
    readRun?: (id: string) => Run | undefined;
    readSlot?: typeof readSlotRow;
  },
) {
  const retryDelaysMs = options?.retryDelaysMs ?? HOSTED_TASK_INIT_RETRY_DELAYS_MS;
  const readRun = options?.readRun ?? getRun;
  const readSlot = options?.readSlot ?? readSlotRow;
  const initialGeneration = run?.engineState?.generation ?? 0;
  const checkAdmitted = () =>
    isHostedInitRetryStillAdmitted(slot, run, initialGeneration, readRun, readSlot);
  const assertAdmittedForRetry = async () => {
    if (!(await checkAdmitted())) {
      throw new Error(
        `Hosted task initialization aborted: run ${run?.id ?? 'unknown'} is no longer admitted on ${slot.slotId}`,
      );
    }
  };
  let attempt = 0;
  for (;;) {
    try {
      const result = await hostedTaskRuntime(
        slot,
        'init',
        requestPath,
        run,
        attempt > 0 ? assertAdmittedForRetry : undefined,
      );
      if (
        result.exitCode !== 0 &&
        pendingDeliveryErrorOf(result) &&
        attempt < retryDelaysMs.length
      ) {
        const delayMs = retryDelaysMs[attempt++]!;
        if (!(await sleepHostedInitRetry(delayMs, checkAdmitted))) return result;
        continue;
      }
      return result;
    } catch (error) {
      if (!isRetryablePreAdmissionHostedInitError(error) || attempt >= retryDelaysMs.length) {
        throw error;
      }
      const delayMs = retryDelaysMs[attempt++]!;
      if (!(await sleepHostedInitRetry(delayMs, checkAdmitted))) throw error;
    }
  }
}

async function assertBlindInputs(slot: SlotVars, dir: string, run: Run) {
  if (
    run.priorQa ||
    run.qaMode === 'warm' ||
    (await slotFileExists(slot, path.posix.join(dir, 'inputs/prior-qa')))
  )
    throw new Error('Blind proof evals cannot receive prior QA inputs');
  const existing = await slotReadFileIfExists(slot, path.posix.join(dir, 'inputs/qa.json'));
  if (existing === null) return;
  const input: unknown = JSON.parse(existing);
  if (!isRecord(input) || input.runId !== run.id || 'priorQa' in input)
    throw new Error('Blind proof evals cannot reuse another QA input');
}

/** The gateway transports task data and mirrors the one producer's final bytes. */
export async function initializeHostedTaskOnSlot(
  slot: SlotVars,
  gatewayTaskDir: string,
  input: HostedTaskInput,
  run?: Run,
  options?: {
    deferSidecars?: boolean;
    retryDelaysMs?: readonly number[];
    readRun?: (id: string) => Run | undefined;
    readSlot?: typeof readSlotRow;
  },
): Promise<ExecutionTemplateReference> {
  if (run?.engineState?.evalExperiment?.blind?.proof)
    await assertBlindInputs(slot, input.task.taskDir, run);
  const requestPath = path.posix.join(input.task.taskDir, `.task-init-${randomUUID()}.json`);
  const request = hostedTaskRequest(slot.slotId, input);
  const hadReceipt = await slotFileExists(
    slot,
    path.posix.join(input.task.taskDir, 'artifacts/harness-provenance.json'),
  );
  await slotMkdir(slot, input.task.taskDir);
  try {
    await slotWriteFiles(slot, path.posix.dirname(requestPath), [
      {
        path: path.posix.basename(requestPath),
        content: Buffer.from(request).toString('base64'),
        mode: 0o600,
      },
    ]);
    const result = await hostedTaskInitWithRetry(slot, requestPath, run, options);
    if (result.exitCode !== 0)
      throw new Error(
        `Node task initialization refused: ${result.stdout || result.stderr}`,
        pendingDeliveryErrorOptions(result),
      );
    const envelope: unknown = JSON.parse(result.stdout);
    if (
      !isRecord(envelope) ||
      envelope.status !== 'ok' ||
      !isRecord(envelope.data) ||
      !isExecutionTemplateReference(envelope.data.executionTemplate)
    )
      throw new Error('Node task initialization returned an invalid result.');
    const reference = envelope.data.executionTemplate;
    if (!hadReceipt && !options?.deferSidecars)
      await syncHostedTaskSidecars(
        slot,
        gatewayTaskDir,
        input.task.taskDir,
        producedTaskFiles,
        run,
      );
    // Every read is a round trip to the slot, and none depends on another.
    const produced = await Promise.all(
      producedTaskFiles.map(async (file) => {
        const remote = path.posix.join(input.task.taskDir, file);
        const optional = ['CHECKLIST.md', 'inputs/bug-input.json'].includes(file);
        return {
          file,
          bytes: await (optional ? slotReadFileIfExists : slotReadFile)(slot, remote),
        };
      }),
    );
    for (const { file, bytes } of produced) {
      if (bytes === null) continue;
      const local = path.join(gatewayTaskDir, file);
      await mkdir(path.dirname(local), { recursive: true });
      await writeFile(local, bytes, 'utf8');
      if (file === 'mark') await chmod(local, 0o755);
    }
    return reference;
  } finally {
    if (await slotFileExists(slot, requestPath)) await slotDeletePath(slot, requestPath);
  }
}

/** Dispatch verifies the node-owned receipt after copying sidecars, before launch. */
export async function verifyHostedTaskOnSlot(slot: SlotVars, taskDir: string): Promise<void> {
  const result = await hostedTaskRuntime(slot, 'verify', taskDir);
  if (result.exitCode !== 0)
    throw new Error(
      `Retained task verification refused: ${result.stdout || result.stderr}`,
      pendingDeliveryErrorOptions(result),
    );
}

/** Initial control-plane sidecars use the existing task transfer implementation. */
export async function syncHostedTaskSidecars(
  slot: SlotVars,
  gatewayTaskDir: string,
  workerTaskDir: string,
  excludeRelativePaths: readonly string[] = [],
  run?: Run,
): Promise<void> {
  const transfer = {
    excludeRelativePaths,
    slotId: slot.slotId,
    ...(run ? { runId: run.id } : {}),
    taskDir: gatewayTaskDir,
    workerTaskAbs: workerTaskDir,
    host: slot.host,
    machine: slot.machine,
    sshTarget: slot.sshTarget,
  };
  await copyPreparedTaskRootSidecars(transfer);
  await copyTaskDirSubdirectories(transfer);
}
