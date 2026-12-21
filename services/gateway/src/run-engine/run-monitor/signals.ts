// Worker SIGNAL.json path resolution, slot probing, and artifact-contract validation.
import {
  type AgentContext,
  isArtifactOnlyScriptedCommandRun,
  isLightweightInteractiveDevRun,
  primaryRoleForFlow,
  type Run,
  type WorkerSignal,
  type WorkerSignalProbeResult,
} from '@farmslot/protocol';

import { selectAgentContext } from '../../agents/contexts.js';
import {
  getOrchestratorTaskRoot,
  loadProjectVars,
  loadSlotVars,
  resolveProjectTaskDirName,
  resolveTaskRelDir,
} from '../../core/config.js';
import { readMonitorSignalFile } from '../../host-services/monitor-slot-ops.js';
import { getRun } from '../../runs/store.js';
import { resolveContextFilePath } from '../../tasks/watcher.js';
import { isTerminalWorkerSignal, normalizeWorkerSignal } from '../../tasks/worker-signals.js';
import { validateTerminalSignalArtifacts } from '../../tasks/worker-terminal-contract.js';

import {
  bindSignalToMonitorContext,
  isWorkerSignalFreshForRun,
  signalMatchesMonitorContext,
} from './signal-freshness.js';
import type { MonitorContextIdentity } from './types.js';

export async function resolveSignalJsonPathForRun(
  run: Run,
  slotId: string,
  monitorContext?: (MonitorContextIdentity & Pick<AgentContext, 'taskFile' | 'signalFile'>) | null,
): Promise<string | undefined> {
  const vars = await loadSlotVars(slotId);
  const pv = await loadProjectVars(vars.projectName);
  const taskDir = resolveProjectTaskDirName(pv.projectJson);
  const orchRoot = getOrchestratorTaskRoot(run.project, pv.projectJson);
  const taskFile = run.taskFile ? (resolveTaskRelDir(run.taskFile, orchRoot) ?? '') : '';
  if (monitorContext?.signalFile) {
    const taskPath = monitorContext.taskFile
      ? resolveContextFilePath(
          vars.remoteRepo,
          monitorContext.taskFile,
          `${vars.remoteRepo}/${taskDir}/${taskFile}/TASK.md`,
        )
      : undefined;
    return resolveContextFilePath(
      vars.remoteRepo,
      monitorContext.signalFile,
      `${vars.remoteRepo}/${taskDir}/${taskFile}/SIGNAL.json`,
      taskPath,
    );
  }
  return taskFile ? `${vars.remoteRepo}/${taskDir}/${taskFile}/SIGNAL.json` : undefined;
}

function displaySignalPath(
  monitorContext:
    | (MonitorContextIdentity & Pick<AgentContext, 'taskFile' | 'signalFile'>)
    | null
    | undefined,
  absolutePath?: string,
): string | null {
  return monitorContext?.signalFile ?? absolutePath ?? null;
}

function parseProbedSignalJson(
  stdout: string,
  displayPath: string | null,
): { ok: true; signal: WorkerSignal } | { ok: false; result: WorkerSignalProbeResult } {
  let parsed: WorkerSignal;
  try {
    parsed = JSON.parse(stdout) as WorkerSignal;
  } catch {
    return {
      ok: false,
      result: {
        ok: false,
        code: 'invalid_json',
        message: 'SIGNAL.json is not valid JSON.',
        signalFile: displayPath,
      },
    };
  }

  const normalized = normalizeWorkerSignal(parsed);
  if (!normalized.ok) {
    return {
      ok: false,
      result: {
        ok: false,
        code: 'invalid_schema',
        message: `SIGNAL.json invalid: ${normalized.reason}`,
        signalFile: displayPath,
        status: String((parsed as { status?: unknown }).status ?? ''),
      },
    };
  }

  return { ok: true, signal: normalized.signal };
}

function validateProbedSignalState(
  runId: string,
  run: Run,
  ctx: AgentContext | undefined | null,
  boundSig: WorkerSignal,
  displayPath: string | null,
): WorkerSignalProbeResult | null {
  if (!signalMatchesMonitorContext(boundSig, ctx)) {
    return {
      ok: false,
      code: 'context_mismatch',
      message: "SIGNAL.json doesn't match this worker context (role/contextId).",
      signalFile: displayPath,
      status: boundSig.status,
      signal: boundSig,
    };
  }

  const latestRun = getRun(runId) ?? run;
  if (!isWorkerSignalFreshForRun(latestRun, boundSig)) {
    return {
      ok: false,
      code: 'stale',
      message: 'SIGNAL.json is older than this run — write a fresh terminal signal.',
      signalFile: displayPath,
      status: boundSig.status,
      signal: boundSig,
    };
  }

  if (
    (boundSig.waitingForOperator || boundSig.operatorWaitIntervals) &&
    ctx?.signalAttemptId &&
    boundSig.attemptId !== ctx.signalAttemptId
  ) {
    return {
      ok: false,
      code: 'context_mismatch',
      message: 'Operator wait belongs to another worker attempt.',
      signalFile: displayPath,
    };
  }

  if (!isTerminalWorkerSignal(boundSig)) {
    const message = isLightweightInteractiveDevRun(run)
      ? `SIGNAL.json exists but status is "${boundSig.status}". After the operator approves publication, create and push the PR, then run \`./mark complete --mark-last\` to open the Farmslot completion handoff.`
      : `SIGNAL.json exists but status is "${boundSig.status}". Run \`./mark complete\` when done.`;
    return {
      ok: false,
      code: 'non_terminal',
      message,
      signalFile: displayPath,
      status: boundSig.status,
      signal: boundSig,
    };
  }

  return null;
}

async function resolveSignalPathOrFail(
  run: Run,
  slotId: string,
  ctx: AgentContext | undefined | null,
  relSignalFile: string | null,
): Promise<{ ok: true; path: string } | { ok: false; result: WorkerSignalProbeResult }> {
  let signalJsonPath: string | undefined;
  try {
    signalJsonPath = await resolveSignalJsonPathForRun(run, slotId, ctx);
  } catch (err) {
    return {
      ok: false,
      result: {
        ok: false,
        code: 'missing_path',
        message: `Could not resolve SIGNAL.json path: ${(err as Error).message}`,
        signalFile: relSignalFile,
      },
    };
  }

  if (!signalJsonPath) {
    return {
      ok: false,
      result: {
        ok: false,
        code: 'missing_path',
        message: 'Could not resolve SIGNAL.json path for this run.',
        signalFile: relSignalFile,
      },
    };
  }

  return { ok: true, path: signalJsonPath };
}

export async function probeWorkerSignalForRun(
  runId: string,
  slotId?: string | null,
  monitorContext?: AgentContext | null,
): Promise<WorkerSignalProbeResult> {
  const run = getRun(runId);
  if (!run) {
    return { ok: false, code: 'missing', message: 'Run not found.', signalFile: null };
  }
  const ctx = monitorContext ?? selectAgentContext(run, { role: primaryRoleForFlow(run.flowType) });
  const relSignalFile = ctx?.signalFile ?? null;

  if (!slotId) {
    return {
      ok: false,
      code: 'no_slot',
      message: 'Run has no slot bound — cannot read SIGNAL.json.',
      signalFile: relSignalFile,
    };
  }

  const resolvedPath = await resolveSignalPathOrFail(run, slotId, ctx, relSignalFile);
  if (!resolvedPath.ok) return resolvedPath.result;

  const signalJsonPath = resolvedPath.path;
  const displayPath = displaySignalPath(ctx, signalJsonPath);

  try {
    const vars = await loadSlotVars(slotId);
    const result = await readMonitorSignalFile(vars, signalJsonPath);
    // 1 is a missing file; anything else is an unreadable file or a failed transport.
    if (result.exitCode !== 0 && result.exitCode !== 1) {
      return {
        ok: false,
        code: 'unreadable',
        message: `Failed to read SIGNAL.json: slot command exited ${result.exitCode}.`,
        signalFile: displayPath,
      };
    }
    if (result.exitCode !== 0 || !result.stdout.trim()) {
      return {
        ok: false,
        code: 'missing',
        message: `No SIGNAL.json at ${displayPath ?? signalJsonPath}. Write one when manual work is done.`,
        signalFile: displayPath,
      };
    }

    const parsed = parseProbedSignalJson(result.stdout, displayPath);
    if (!parsed.ok) return parsed.result;

    const boundSig = bindSignalToMonitorContext(parsed.signal, ctx);
    const stateFailure = validateProbedSignalState(runId, run, ctx, boundSig, displayPath);
    if (stateFailure) return stateFailure;

    const artifactValidation = await validateTerminalSignalArtifacts(
      slotId,
      signalJsonPath,
      boundSig,
      ctx?.taskFile,
      isArtifactOnlyScriptedCommandRun(run)
        ? { project: run.project, commandRef: run.scripted.commandRef }
        : undefined,
    );
    if (!artifactValidation.ok) {
      return {
        ok: false,
        code:
          artifactValidation.kind === 'infrastructure'
            ? 'terminal_contract_infrastructure'
            : 'artifact_contract',
        message: artifactValidation.message,
        signalFile: displayPath,
        status: boundSig.status,
        signal: boundSig,
      };
    }

    return {
      ok: true,
      code: 'ready',
      message: 'Terminal SIGNAL.json is valid — ready to resume.',
      signalFile: displayPath,
      status: boundSig.status,
      signal: boundSig,
    };
  } catch (err) {
    return {
      ok: false,
      code: 'unreadable',
      message: `Failed to read SIGNAL.json: ${(err as Error).message}`,
      signalFile: displayPath,
    };
  }
}

export async function readFreshTerminalSignalForRun(
  runId: string,
  slotId?: string | null,
  monitorContext?: AgentContext | null,
): Promise<WorkerSignal | undefined> {
  const probe = await probeWorkerSignalForRun(runId, slotId, monitorContext);
  return probe.ok ? probe.signal : undefined;
}
