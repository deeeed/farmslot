import path from 'node:path';

import type { NativeWorkerLaunch } from '@farmslot/agent-runtime/native';
import {
  type AgentRole,
  isPiFarmslotHarnessProfileId,
  type NativeProfileReference,
  normalizeHarnessProfileId,
  type ReviewValidationDepth,
  type SafetyTier,
} from '@farmslot/protocol';
import {
  currentProjectSources,
  resolveRunnerPath,
  sourceWorkerEnvironment,
} from '@farmslot/slot-config';

import { runnerRuntimeDir } from '../../../../../scripts/lib/runner-runtime.cjs';
import { execOnSlot } from '../../core/exec.js';
import { loadSlotVars, type ProjectVars, type RawProjectJson } from '../../core/index.js';
import {
  machineShellEnv,
  projectCommandEnvOptions,
  resolveProjectCommandEnv,
} from '../../core/project-env.js';
import { shellQuote } from '../../core/tmux.js';
import type { BlindTrialWorkerBoundary } from '../../evals/blind-git.js';
import { blindNativeLaunch, nativeCodexRuntimeDir } from '../../evals/blind-native-worker.js';
import { ensureNodeSupportBundle } from '../../node-support/ensure.js';
import { resolveRunnerEffort, taskRecipeTrustEnvironment } from '../launch-command.js';
import {
  normalizeRunner,
  reviewerLaunchEnvironmentKeys,
  runnerSupportsEffort,
} from '../registry.js';
import { buildRunnerObservabilityInstallCommand } from '../runner-observability.js';
import { resolveRunnerAccountForDispatch } from '../status-provider.js';

import { validateNativeRunner } from './manager.js';
import { assertNativeProfileSlot } from './worker-profile.js';

interface NativeWorkerLaunchInput {
  vars: Awaited<ReturnType<typeof loadSlotVars>>;
  project: RawProjectJson;
  projectVars?: ProjectVars;
  runner: string;
  model: string;
  effort?: string;
  safetyTier: SafetyTier;
  role: AgentRole;
  reviewValidationDepth?: ReviewValidationDepth;
  /** From modelQuestionsForRun. */
  modelQuestions?: 'off';
  /** Optional built-in harness profile id (`pi-stock`, `pi-farmslot-v1`, `pi-farmslot-v1+subagent`). */
  harnessProfileId?: string;
  domain?: string;
  taskDir: string;
  leaseId: string;
  sessionId: string;
  prepareAccount: boolean;
  accountLabel?: string;
  profile?: NativeProfileReference;
  /** Recorded execution route for an existing or retained worker binding. */
  executionNodeId?: string;
  stateDirectory?: string;
  recordAccount?: (label: string | undefined) => Promise<void>;
  /** A bound run's pinned recipe libraries (pinnedTaskLibraries). */
  taskLibraries?: ReadonlyMap<string, string>;
  /** The run's capsule (blindTrialWorkerBoundary); its worker starts inside it or not at all. */
  blind?: BlindTrialWorkerBoundary;
}

function codexInstallLocation(input: NativeWorkerLaunchInput) {
  const runtimeDir = nativeCodexRuntimeDir({
    stateDirectory: input.stateDirectory,
    runtimeDir: input.projectVars?.runtimeDir ?? '.agent',
    sessionId: input.sessionId,
    blind: Boolean(input.blind),
  });
  const installRepo =
    runtimeDir === input.stateDirectory ? input.stateDirectory : input.vars.remoteRepo;
  return { installRepo, runtimeDir };
}

export async function prepareNativeWorkerLaunch(
  input: NativeWorkerLaunchInput,
): Promise<{ launch: NativeWorkerLaunch; accountLabel?: string }> {
  const { vars } = input;
  const runner = normalizeRunner(input.runner);
  if (input.profile) {
    assertNativeProfileSlot(input.profile, vars, input.executionNodeId);
    if (input.profile.runner !== runner)
      throw new Error('Selected native profile belongs to another runner');
    if (input.accountLabel)
      throw new Error('Choose either a native configuration profile or a legacy account label');
  }
  validateNativeRunner(runner, input.model);
  const effort = resolveRunnerEffort(runner, input.effort, input.model, vars.machine, 'native');
  if (!runnerSupportsEffort(runner, input.model, effort))
    throw new Error('Selected native runner/model does not support this effort');
  const environment = resolveProjectCommandEnv(input.project, {
    ...projectCommandEnvOptions(vars, input.projectVars, input.domain ?? ''),
    ...(input.taskLibraries ? { taskLibraries: input.taskLibraries } : {}),
  });
  // Static reviewers need the selected home and pool for retained marker commands.
  // Unrelated pool tool selections must not change their launch identity.
  const machineHome = vars.machineEnv?.FARMSLOT_HOME;
  const machinePool = vars.machineEnv?.FARMSLOT_POOL_DIR;
  const machineEnv = machineShellEnv(
    input.role === 'review' && input.reviewValidationDepth === 'static-code'
      ? {
          machine: vars.machine,
          host: vars.host,
          machineEnv: {
            ...(machineHome === undefined ? {} : { FARMSLOT_HOME: machineHome }),
            ...(machinePool === undefined ? {} : { FARMSLOT_POOL_DIR: machinePool }),
          },
        }
      : vars,
  );
  environment.set = { ...environment.set, ...machineEnv };
  environment.unset = environment.unset.filter((name) => !Object.hasOwn(machineEnv, name));
  const sources = currentProjectSources();
  if (sources) {
    const sourceEnv = sourceWorkerEnvironment(sources);
    environment.set = { ...environment.set, ...sourceEnv };
    environment.unset = environment.unset.filter((name) => !Object.hasOwn(sourceEnv, name));
  }
  const taskRoot = path.posix.isAbsolute(input.taskDir)
    ? input.taskDir
    : path.posix.join(vars.remoteRepo, input.taskDir);
  const inherited = await execOnSlot(
    vars,
    `test -f ${shellQuote(path.posix.join(taskRoot, 'inputs/inherited/recipe-source.json'))}`,
  );
  if (inherited.exitCode !== 0 && inherited.exitCode !== 1)
    throw new Error('Cannot establish native worker recipe-source ownership');
  const trust = taskRecipeTrustEnvironment(inherited.exitCode === 0);
  for (const name of trust.unset) delete environment.set[name];
  environment.unset = [...new Set([...environment.unset, ...trust.unset])];
  environment.set = { ...environment.set, ...trust.set };

  let accountLabel = input.accountLabel;
  let launchAccountLabel: string | null | undefined;
  if (input.prepareAccount && !input.profile) {
    const account = await resolveRunnerAccountForDispatch({
      vars,
      runnerId: runner,
      slotId: vars.slotId,
      forcedLabel: accountLabel,
    });
    if (!account && accountLabel)
      throw new Error('This native runner does not support named account binding');
    accountLabel = account?.account.label ?? accountLabel;
    launchAccountLabel = account?.bind.launchAccountLabel;
    await input.recordAccount?.(accountLabel);
  }
  if (runner === 'codex' && !input.profile) {
    const { installRepo, runtimeDir } = codexInstallLocation(input);
    if (input.prepareAccount) {
      const support = await ensureNodeSupportBundle(
        vars,
        input.projectVars?.runtimeDir ?? '.agent',
        {
          projectVars: input.projectVars,
        },
      );
      const installed = await execOnSlot(
        vars,
        buildRunnerObservabilityInstallCommand(vars, runner, installRepo, runtimeDir, {
          accountLabel: launchAccountLabel,
          supportDir: support?.supportDir,
        }),
      );
      if (installed.exitCode !== 0)
        throw new Error(
          `Native worker account setup failed on ${vars.machine} (exit ${installed.exitCode})`,
        );
    }
    const home = path.posix.join(runnerRuntimeDir(installRepo, runtimeDir), 'codex-home');
    const ready = await execOnSlot(
      vars,
      `test -f ${shellQuote(path.posix.join(home, 'config.toml'))}`,
    );
    if (ready.exitCode !== 0)
      throw new Error(
        'Native worker account configuration is unavailable; refresh native setup before dispatch',
      );
    environment.set.CODEX_HOME = home;
  }
  // The host starts the runner's native adapter, as a chat session does.
  // Only the slot's configured executable overrides the adapter's default.
  const executable = resolveRunnerPath(vars, runner).trim();
  // Only forward an explicit Pi harness profile (`pi-stock` or `pi-farmslot-v1`) so unprofiled
  // default launches omit `harnessProfileId` and remain wire-compatible with older deployed nodes.
  const explicitPiProfileId =
    runner === 'pi' ? normalizeHarnessProfileId(input.harnessProfileId) : undefined;
  // Bind FARMSLOT_TASK_DIR when @farmslot/pi-extension is active. Keeping it in `environment.set`
  // hashes it into the launch digest, ensuring a live pi-farmslot-v1 process fails closed instead
  // of silently reusing a stale task directory across a handoff to a different task.
  if (isPiFarmslotHarnessProfileId(explicitPiProfileId) && input.taskDir.trim()) {
    const resolvedTaskDir = path.posix.isAbsolute(input.taskDir)
      ? input.taskDir
      : path.posix.join(vars.remoteRepo, input.taskDir);
    environment.set.FARMSLOT_TASK_DIR = resolvedTaskDir;
    environment.unset = environment.unset.filter((name) => name !== 'FARMSLOT_TASK_DIR');
  }

  return {
    accountLabel,
    launch: {
      leaseId: input.leaseId,
      ...(executable ? { executable } : {}),
      ...blindNativeLaunch({
        boundary: input.blind,
        vars,
        runner,
        model: input.model,
        environment,
      }),
      ...(input.role === 'review'
        ? {
            reviewerEnvironmentKeys: reviewerLaunchEnvironmentKeys(
              runner,
              input.model,
              environment.set,
            ),
          }
        : {}),
      safetyTier: input.safetyTier,
      ...(input.role === 'review' ? { approvalPolicy: 'never' } : {}),
      ...(input.modelQuestions ? { modelQuestions: input.modelQuestions } : {}),
      ...(explicitPiProfileId ? { harnessProfileId: explicitPiProfileId } : {}),
      ...(accountLabel ? { accountLabel } : {}),
      ...(effort ? { effort } : {}),
    },
  };
}
