import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  type ExecResult,
  isRecord,
  Methods,
  type PeerVersionDeclaration,
  type Run,
  type SubStepRecord,
} from '@farmslot/protocol';
import { currentProjectSources } from '@farmslot/slot-config';

import {
  farmslotRoot,
  getOrchestratorTaskRoot,
  loadProjectVars,
  loadSlotVars,
  type ProjectVars,
  resolveProjectTaskDirName,
  resolveTaskRelDir,
  type SlotVars,
} from '../core/config.js';
import { EXEC_TIMEOUT_EXIT_CODE, execOnSlot } from '../core/exec.js';
import { withMachineEnv } from '../core/project-env.js';
import { readSlotRow } from '../core/state.js';
import { shellQuote } from '../core/tmux.js';
import { isBlindReviewRun } from '../evals/trial-policy.js';
import { getNode } from '../fleet/machine-registry.js';
import { NodeStdinUnsupportedError } from '../fleet/node-exec-options.js';
import { wrapWorkerShellCommand } from '../runners/launch-command.js';
import { routeNativeExecution } from '../runners/native/node.js';
import { getRunnerDefinition } from '../runners/registry.js';
import {
  RUNNER_OBSERVABILITY_BUNDLE_HASH,
  runnerObservabilitySource,
} from '../runners/runner-observability.js';
import { getRun, updateRunStep } from '../runs/store.js';
import { runtimeCapabilityStatus } from '../runtime-capabilities/registry-handle.js';
import { verifyExecutionSources } from '../sources/runtime.js';
import { agentRuntimeScriptForSlot } from '../tasks/agent-runtime-script.js';

import { needsExecutionReadiness } from './execution-readiness.js';
import { isTerminalTeardownInFlight } from './terminal-teardown-registry.js';
import { workerEnvironmentCommand } from './worker-environment-command.js';
import { inspectWorkerLaunchLeftovers } from './worker-leftovers-preflight.js';
import { type LaunchProbeResult, runLaunchPreflight } from './worker-preflight.js';
import {
  workerSourceCompatibility,
  type WorkerSourceExpectation,
  workerSourceProbeCommand,
  type WorkerSourceProbeResult,
} from './worker-source-preflight.js';
import {
  inspectToolchain,
  readLaunchPackPins,
  toolchainProbeCommand,
} from './worker-toolchain-preflight.js';

function probeResult(raw: string): WorkerSourceProbeResult {
  const value: unknown = JSON.parse(raw);
  if (
    !isRecord(value) ||
    typeof value.detail !== 'string' ||
    (value.status !== 'verified' && value.status !== 'mismatch' && value.status !== 'unverified')
  )
    return { status: 'unverified', detail: 'Probe response is unavailable or invalid.' };
  let peerVersions: PeerVersionDeclaration | undefined;
  if (value.peerVersions !== undefined) {
    const facts = value.peerVersions;
    if (
      !isRecord(facts) ||
      ['protocolVersion', 'minimumProtocolVersion', 'runtimeVersion', 'minimumRuntimeVersion'].some(
        (field) => facts[field] !== undefined && typeof facts[field] !== 'string',
      )
    )
      return {
        status: 'mismatch',
        detail: 'Selected worker source has malformed peer version declarations.',
      };
    peerVersions = {
      protocolVersion:
        typeof facts.protocolVersion === 'string' ? facts.protocolVersion : undefined,
      minimumProtocolVersion:
        typeof facts.minimumProtocolVersion === 'string' ? facts.minimumProtocolVersion : undefined,
      runtimeVersion: typeof facts.runtimeVersion === 'string' ? facts.runtimeVersion : undefined,
      minimumRuntimeVersion:
        typeof facts.minimumRuntimeVersion === 'string' ? facts.minimumRuntimeVersion : undefined,
    };
  }
  return {
    status: value.status,
    detail: value.detail,
    ...(peerVersions ? { peerVersions } : {}),
    ...(value.retry === false ? { retry: false } : {}),
    ...(typeof value.runnerObservabilityHash === 'string'
      ? { runnerObservabilityHash: value.runnerObservabilityHash }
      : {}),
    ...(value.taskVerified === true ? { taskVerified: true } : {}),
  };
}

async function packageVersion(name: string): Promise<string> {
  const value: unknown = JSON.parse(
    await readFile(path.join(farmslotRoot(), 'packages', name, 'package.json'), 'utf8'),
  );
  if (!isRecord(value) || typeof value.version !== 'string')
    throw new Error(`Missing ${name} package version`);
  return value.version;
}

function workerTaskDir(run: Run | undefined, vars: SlotVars, project: ProjectVars): string | null {
  if (!run?.taskFile) return null;
  const relative = resolveTaskRelDir(
    run.taskFile,
    getOrchestratorTaskRoot(run.project, project.projectJson),
  );
  return relative === null
    ? null
    : path.posix.join(vars.remoteRepo, resolveProjectTaskDirName(project.projectJson), relative);
}

/**
 * The slot's or project's configured launch inputs changed while the launch was being checked
 * (a pool or project file rewrite). No worker has received the task: a tmux runner that already
 * started is stopped before this escapes, and a native reservation the host never received
 * forgets the launch it was prepared for. A fresh attempt re-reads the inputs. (A native worker
 * that already accepted the task is reconciled on retry instead.)
 */
export class WorkerLaunchInputsChangedError extends Error {
  override name = 'WorkerLaunchInputsChangedError';
}

export interface WorkerLaunchPreflightInput {
  runId?: string;
  vars: SlotVars;
  projectVars?: ProjectVars;
  assertCurrent?: () => void;
  record?: (name: string, detail: string, outcome: SubStepRecord['outcome']) => void;
  wrapCommand?: (command: string) => string;
  /** Current bundle synchronized before the read-only launch checks. */
  supportDir?: string;
  environment?: { set: Record<string, string>; unset: string[] };
  /**
   * The full check of the retained task's pin, when the caller left it to this preflight. The code
   * probe does it; this runs only if the probe could not, and its refusal stops the launch.
   */
  verifyTask?: () => Promise<void>;
}

/** A node that cannot take stdin stays that way until it is updated: retrying only delays launch. */
async function execProbe(
  ...args: Parameters<typeof execOnSlot>
): Promise<ExecResult | LaunchProbeResult> {
  try {
    return await execOnSlot(...args);
  } catch (error) {
    if (!(error instanceof NodeStdinUnsupportedError)) throw error;
    return { status: 'unverified', detail: error.message, retry: false };
  }
}

async function verifyOwedTask(
  input: Pick<WorkerLaunchPreflightInput, 'verifyTask'>,
  taskVerified: boolean,
  assertCurrent: () => Promise<void>,
): Promise<void> {
  if (taskVerified || !input.verifyTask) return;
  await input.verifyTask();
  await assertCurrent();
}

function nodePeerMismatch(machine: string): LaunchProbeResult | undefined {
  const node = getNode(machine);
  if (node?.versionMatch !== false) return undefined;
  return {
    status: 'mismatch',
    detail:
      node.compatibilityReason ??
      `${machine} node declares an incompatible protocol/runtime peer. Update the peer below its supported minimum, then retry.`,
  };
}

/** Returns the same binding fence for the launch owner's final irreversible boundary. */
export async function admitWorkerLaunch(
  input: WorkerLaunchPreflightInput,
): Promise<() => Promise<void>> {
  const initial = input.runId ? getRun(input.runId) : undefined;
  const snapshot = initial
    ? structuredClone({
        slotId: initial.slotId,
        taskFile: initial.taskFile,
        activeTaskFile: initial.activeTaskFile,
        generation: initial.engineState?.generation ?? 0,
        status: initial.status,
        sourceProvenance: initial.sourceProvenance,
        sourcePlan: initial.sourcePlan,
      })
    : null;
  // Native callers resolve the checkout path before admission. Fence the configured inputs
  // against the same configured representation, while probing the actual launch path.
  const originalVars = structuredClone(await loadSlotVars(input.vars.slotId));
  const project = input.projectVars ?? (await loadProjectVars(input.vars.projectName));
  const originalConfig = structuredClone(project.projectJson);
  const assertRunCurrent = () => {
    input.assertCurrent?.();
    const current = input.runId ? getRun(input.runId) : undefined;
    if (
      snapshot &&
      (!current ||
        !isDeepStrictEqual(snapshot, {
          slotId: current.slotId,
          taskFile: current.taskFile,
          activeTaskFile: current.activeTaskFile,
          generation: current.engineState?.generation ?? 0,
          status: current.status,
          sourceProvenance: current.sourceProvenance,
          sourcePlan: current.sourcePlan,
        }))
    )
      throw new Error(
        'Worker launch preflight was superseded; retry under the current run generation.',
      );
  };
  const assertCurrent = async () => {
    assertRunCurrent();
    const vars = await loadSlotVars(input.vars.slotId);
    const latestProject = await loadProjectVars(input.vars.projectName);
    if (
      !isDeepStrictEqual(vars, originalVars) ||
      !isDeepStrictEqual(latestProject.projectJson, originalConfig)
    )
      throw new WorkerLaunchInputsChangedError(
        'Worker launch inputs changed during preflight; retry this run with its current slot/source selection.',
      );
    const slot = await readSlotRow(input.vars.slotId);
    if (slot?.current_run_id && slot.current_run_id !== input.runId)
      throw new Error(
        `Worker launch slot ${input.vars.slotId} is now owned by ${slot.current_run_id}; this attempt cannot launch.`,
      );
    assertRunCurrent();
  };
  // A native worker runs in the environment its node's agent-runtime builds (asdf's shims ahead
  // of PATH included). Probe in that same environment, through the same function, so the probe
  // sees the worker's Node rather than the host's first one (F318).
  const workerEnvironmentScript = input.environment
    ? await agentRuntimeScriptForSlot(input.vars, 'native-worker-env.cjs')
    : undefined;
  const inShell = (command: string): { command: string; stdin?: string } => {
    const body = `cd ${shellQuote(input.vars.remoteRepo)} && ${command}`;
    if (workerEnvironmentScript && input.environment)
      return workerEnvironmentCommand(workerEnvironmentScript, input.environment, body, input.vars);
    if (input.wrapCommand) return { command: input.wrapCommand(body) };
    return {
      command: wrapWorkerShellCommand(withMachineEnv(body, input.vars), {
        vars: input.vars,
        projectVars: project,
        projectJson: project.projectJson,
        runDomain: initial?.domain,
      }),
    };
  };
  const execute = async (command: string, signal: AbortSignal, timeout: number) => {
    const shell = inShell(command);
    const result = await execProbe(input.vars, shell.command, {
      signal,
      timeout,
      selectNodeSupport: false,
      stdin: shell.stdin,
    });
    if ('status' in result) return result;
    if (result.exitCode === EXEC_TIMEOUT_EXIT_CODE || signal.aborted)
      return {
        status: 'unverified',
        detail: 'Execution host probe timed out.',
      } satisfies LaunchProbeResult;
    if (result.exitCode !== 0)
      return {
        status: 'unverified',
        detail: `Execution host probe exited ${result.exitCode}: ${result.stderr.trim()}`,
      } satisfies LaunchProbeResult;
    return result.stdout;
  };
  const requiresBundle =
    !input.environment &&
    Boolean(
      initial?.metrics.runner &&
      getRunnerDefinition(initial.metrics.runner).usesObservabilityBundle,
    );
  const probeDetails = new Map<string, string>();
  let taskVerified = false;
  await runLaunchPreflight(
    [
      {
        name: 'code',
        requireVerified: requiresBundle,
        inspect: async (signal, timeout) => {
          const incompatible = nodePeerMismatch(input.vars.machine);
          if (incompatible) return incompatible;
          const sources = currentProjectSources() ?? project.sourceContext;
          if (sources) {
            try {
              await verifyExecutionSources(
                input.vars.machine,
                sources.execution ?? sources.materialization,
              );
            } catch (error) {
              if (error instanceof Error && error.message.startsWith('Source drift:'))
                return {
                  status: 'mismatch',
                  detail: `${error.message}. Repair the admitted source through its existing owner and retry this run.`,
                };
              throw error;
            }
          }
          let runnerObservability: WorkerSourceExpectation['runnerObservability'];
          if (requiresBundle) {
            runnerObservability = {
              sourceDir: runnerObservabilitySource(input.vars, input.supportDir) ?? null,
              hash: RUNNER_OBSERVABILITY_BUNDLE_HASH,
            };
          }
          const command = workerSourceProbeCommand({
            cliVersion: await packageVersion('cli'),
            protocolVersion: await packageVersion('protocol'),
            runtimeScript: await agentRuntimeScriptForSlot(input.vars, 'task-init-cli.mjs'),
            taskDir: workerTaskDir(initial, input.vars, project),
            ...(input.runId ? { runId: input.runId } : {}),
            repoRoot: input.vars.remoteRepo,
            ...(runnerObservability ? { runnerObservability } : {}),
          });
          const result = await execute(command, signal, timeout);
          if (typeof result !== 'string') return result;
          const observed = probeResult(result);
          taskVerified = observed.taskVerified === true;
          if (
            runnerObservability &&
            (!('runnerObservabilityHash' in observed) ||
              observed.runnerObservabilityHash !== runnerObservability.hash)
          )
            return {
              status: 'mismatch',
              detail: `RUNNER_OBSERVABILITY_BUNDLE_MISMATCH: ${observed.detail}`,
            };
          return {
            ...workerSourceCompatibility(observed),
            ...(runnerObservability ? { requiredFactsVerified: true as const } : {}),
          };
        },
      },
      {
        name: 'toolchain',
        inspect: async (signal, timeout) => {
          const pins = await readLaunchPackPins({
            fixturesDir: project.projectFixturesDir,
            bound: Boolean(currentProjectSources() ?? project.sourceContext),
          });
          const nodeOnly = Boolean(initial && isBlindReviewRun(initial));
          const probe = toolchainProbeCommand(pins ?? '', { nodeOnly });
          const result = await execute(probe, signal, timeout);
          if (typeof result !== 'string') return result;
          return inspectToolchain(result, input.vars.slotId, {
            packDeclarationVerified: pins !== null,
            branchUpdateFlow: initial?.status === 'dispatching' ? initial.flowType : undefined,
            nodeMustStart:
              initial?.status === 'dispatching' &&
              initial.flowType !== 'pr-complete' &&
              needsExecutionReadiness(initial),
          });
        },
      },
      {
        name: 'leftovers',
        inspect: async () =>
          initial
            ? inspectWorkerLaunchLeftovers(initial, {
                cleanupInFlight: isTerminalTeardownInFlight,
                readSlot: readSlotRow,
                capabilities: (slotId, ownerRunId) =>
                  runtimeCapabilityStatus({ slotId, ownerRunId }),
                readNative: (binding) =>
                  routeNativeExecution(binding.ownerPrincipalId, Methods.NATIVE_SESSION_READ, {
                    executionNodeId: binding.executionNodeId,
                    sessionId: binding.sessionId,
                    limit: 1,
                  }),
              })
            : {
                status: 'unverified',
                detail: 'No persisted run attempt owns this launch.',
                retry: false,
              },
      },
    ],
    {
      assertCurrent,
      record: (name, result, attempts, elapsedMs) => {
        const detail = `${input.vars.slotId} ${result.status}: ${result.detail} [attempts=${attempts}, elapsed=${Math.round(elapsedMs)}ms]`;
        const probeName = `preflight-${name}`;
        probeDetails.set(probeName, detail);
        const outcome =
          result.status === 'verified' ? 'ok' : result.status === 'mismatch' ? 'failed' : 'skipped';
        input.record?.(probeName, detail, outcome);
        if (input.runId) {
          const current = getRun(input.runId);
          const active =
            current?.steps.find((step) => step.status === 'running') ??
            current?.steps.find((step) => step.name === 'dispatch');
          // Relaunches have no dispatch collector. Keep their evidence on the dispatch
          // step so completing the current review/watch step cannot replace it.
          const durable = !input.record
            ? (current?.steps.find((step) => step.name === 'dispatch') ?? active)
            : undefined;
          if (durable)
            updateRunStep(input.runId, durable.name, {
              outputs: {
                ...durable.outputs,
                subSteps: [
                  ...(Array.isArray(durable.outputs?.subSteps)
                    ? durable.outputs.subSteps
                    : []
                  ).filter((entry: unknown) => !isRecord(entry) || entry.name !== probeName),
                  { name: probeName, outcome, detail, durationMs: Math.round(elapsedMs) },
                ],
              },
            });
          if (active)
            updateRunStep(input.runId, active.name, {
              detail: [...probeDetails].map(([probe, value]) => `${probe}: ${value}`).join('\n'),
            });
        }
      },
    },
  );
  await verifyOwedTask(input, taskVerified, assertCurrent);
  return assertCurrent;
}
