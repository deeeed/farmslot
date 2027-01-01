import path from 'node:path';

import type { NativeWorkerLaunch } from '@farmslot/agent-runtime/native';
import {
  type AgentRole,
  isPiFarmslotHarnessProfileId,
  type NativeProfileReference,
  normalizeHarnessProfileId,
  parsePrivacyTier,
  type PrivacyTier,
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
  type SelectedRecipeLibraries,
} from '../../core/project-env.js';
import { shellQuote } from '../../core/tmux.js';
import type { BlindTrialWorkerBoundary } from '../../evals/blind-git.js';
import { blindNativeLaunch, nativeCodexRuntimeDir } from '../../evals/blind-native-worker.js';
import { providerEnvironmentNames } from '../../host-services/provider-roots.js';
import { ensureNodeSupportBundle } from '../../node-support/ensure.js';
import { retryPendingNodeSupport } from '../../run-engine/transient-step-retry.js';
import { resolveRunnerEffort, taskRecipeTrustEnvironment } from '../launch-command.js';
import { hostResolveProviderAccount } from '../provider-account-host.js';
import { AMBIENT_ACCOUNT_LABEL, type ResolvedProviderAccount } from '../provider-accounts.js';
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
  privacyTier?: PrivacyTier;
  profile?: NativeProfileReference;
  /** Recorded execution route for an existing or retained worker binding. */
  executionNodeId?: string;
  stateDirectory?: string;
  recordAccount?: (label: string | undefined, hostLogin: boolean | undefined) => Promise<void>;
  /** A bound run's pinned recipe libraries (pinnedTaskLibraries). */
  taskLibraries?: ReadonlyMap<string, string>;
  selectedLibraries?: SelectedRecipeLibraries;
  /** The run's capsule (blindTrialWorkerBoundary); its worker starts inside it or not at all. */
  blind?: BlindTrialWorkerBoundary;
  /** Set for the worker of a lead-driven run, which is told its run and task directory. */
  leadDrivenRunId?: string;
  /** Values a blind trial's reviewer gets outside the capsule (blindReviewerEnvironment). */
  blindReviewer?: Record<string, string>;
}

const CLAUDE_ACCOUNT_UNSET_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
] as const;

function effectiveWorkerPrivacyTier(input: NativeWorkerLaunchInput): PrivacyTier | undefined {
  const projectTier = parsePrivacyTier(input.project.privacy_tier, 'project: privacy_tier');
  if (input.privacyTier === 'local' || projectTier === 'local') return 'local';
  if (input.privacyTier && projectTier && input.privacyTier !== projectTier) return 'local';
  return input.privacyTier ?? projectTier;
}

async function applyClaudeAccountEnvironment(options: {
  vars: NativeWorkerLaunchInput['vars'];
  accountLabel: string | undefined;
  resolvedAccount: ResolvedProviderAccount | undefined;
  environment: { set: Record<string, string>; unset: string[] };
}): Promise<void> {
  const { vars, accountLabel, resolvedAccount, environment } = options;
  const claudeAccount =
    resolvedAccount ??
    (accountLabel && accountLabel !== AMBIENT_ACCOUNT_LABEL
      ? await retryPendingNodeSupport(() =>
          hostResolveProviderAccount({
            vars,
            slotId: vars.slotId,
            provider: 'claude',
            forcedLabel: accountLabel,
          }),
        )
      : undefined);
  if (!claudeAccount || claudeAccount.ambient || !claudeAccount.authPath) return;
  environment.set.CLAUDE_CONFIG_DIR = claudeAccount.authPath;
  environment.set.CLAUDE_SECURESTORAGE_CONFIG_DIR = claudeAccount.authPath;
  for (const name of CLAUDE_ACCOUNT_UNSET_ENV) delete environment.set[name];
  environment.unset = [
    ...new Set([
      ...environment.unset.filter(
        (name) => name !== 'CLAUDE_CONFIG_DIR' && name !== 'CLAUDE_SECURESTORAGE_CONFIG_DIR',
      ),
      ...CLAUDE_ACCOUNT_UNSET_ENV,
    ]),
  ];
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

/**
 * Static reviewers need the selected home and pool for retained marker commands, and the recipe
 * provider the project declares: a task's retained harness verifies itself against that root.
 * Unrelated pool tool selections stay out.
 */
function staticReviewerMachineEnv(
  machineEnv: Record<string, string> | undefined,
  project: RawProjectJson,
): Record<string, string> {
  const provider = providerEnvironmentNames(project.recipe?.provider);
  const names = ['FARMSLOT_HOME', 'FARMSLOT_POOL_DIR', provider.root, provider.bin];
  return Object.fromEntries(
    Object.entries(machineEnv ?? {}).filter(([name]) => names.includes(name)),
  );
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
    taskLibraries: input.taskLibraries,
    selectedLibraries: input.selectedLibraries,
  });
  const machineEnv = machineShellEnv(
    input.role === 'review' && input.reviewValidationDepth === 'static-code'
      ? {
          machine: vars.machine,
          host: vars.host,
          machineEnv: staticReviewerMachineEnv(vars.machineEnv, input.project),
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
  environment.set = { ...environment.set, ...trust.set, ...input.blindReviewer };

  let resolvedAccount: ResolvedProviderAccount | undefined;
  let accountLabel = input.accountLabel;
  let launchAccountLabel: string | null | undefined;
  if (input.prepareAccount && !input.profile) {
    const account = await retryPendingNodeSupport(() =>
      resolveRunnerAccountForDispatch({
        vars,
        runnerId: runner,
        slotId: vars.slotId,
        forcedLabel: accountLabel,
        privacyTier: effectiveWorkerPrivacyTier(input),
      }),
    );
    if (!account && accountLabel)
      throw new Error('This native runner does not support named account binding');
    resolvedAccount = account?.account;
    accountLabel = account?.account.label ?? accountLabel;
    launchAccountLabel = account?.bind.launchAccountLabel;
    await input.recordAccount?.(accountLabel, resolvedAccount?.ambient);
  }
  if (runner === 'claude' && !input.profile) {
    await applyClaudeAccountEnvironment({ vars, accountLabel, resolvedAccount, environment });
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
  // A lead-driven worker gets it for any runner, together with its run (ADR-088).
  if (
    (isPiFarmslotHarnessProfileId(explicitPiProfileId) || input.leadDrivenRunId) &&
    input.taskDir.trim()
  ) {
    const resolvedTaskDir = path.posix.isAbsolute(input.taskDir)
      ? input.taskDir
      : path.posix.join(vars.remoteRepo, input.taskDir);
    environment.set.FARMSLOT_TASK_DIR = resolvedTaskDir;
    environment.unset = environment.unset.filter((name) => name !== 'FARMSLOT_TASK_DIR');
  }
  if (input.leadDrivenRunId) {
    environment.set.FARMSLOT_RUN_ID = input.leadDrivenRunId;
    environment.unset = environment.unset.filter((name) => name !== 'FARMSLOT_RUN_ID');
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
