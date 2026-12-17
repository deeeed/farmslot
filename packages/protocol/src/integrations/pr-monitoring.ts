import type { WorkerTransport } from '../contracts/agents.js';
import {
  assertMonitoredPRIdentity,
  monitoredPRKey,
  monitoredPRUrl,
  type PRExecutionChoice,
  type PRExecutionProfile,
  type PRMonitorConfig,
  type PRMonitorPolicy,
  type PRRepairCheckRule,
  type PRRepairExecutionProfile,
  type PRRepairResourceGuardrails,
  type PRSlotExecutionChoice,
  type PRSlotExecutionProfile,
  type PRSourceAccount,
  type PRWorkspaceExecutionChoice,
  type PRWorkspaceExecutionProfile,
} from '../contracts/pr-monitoring.js';
import { parseNativeProfileReference, sameNativeProfileReference } from '../rpc/native-profile.js';

export { assertMonitoredPRIdentity, monitoredPRKey, monitoredPRUrl };

function record(value: unknown, path: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${path} must be an object`);
  }
}

function fields(value: Record<string, unknown>, allowed: string[], path: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`${path}.${key} is not supported`);
  }
}

function text(value: unknown, path: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > 256) {
    throw new Error(`${path} must be a non-empty trimmed string of at most 256 characters`);
  }
}

function strings(value: unknown, path: string, allowEmpty = false): asserts value is string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) || value.length > 100) {
    throw new Error(`${path} must be an array with ${allowEmpty ? '0' : '1'} to 100 values`);
  }
  value.forEach((item, index) => text(item, `${path}[${index}]`));
  if (new Set(value).size !== value.length) throw new Error(`${path} contains duplicate values`);
}

function integer(value: unknown, min: number, max: number, path: string): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${path} must be an integer between ${min} and ${max}`);
  }
}

function assertWorkspaceExecutionOptions(value: Record<string, unknown>) {
  if (
    value.repairTier !== undefined &&
    value.repairTier !== 'tier-a' &&
    value.repairTier !== 'tier-b'
  ) {
    throw new Error('execution.repairTier must be tier-a or tier-b');
  }
  if (value.transport !== undefined && value.transport !== 'tmux' && value.transport !== 'native') {
    throw new Error('execution.transport must be tmux or native');
  }
  const nativeProfile =
    value.nativeProfile === undefined
      ? undefined
      : parseNativeProfileReference(value.nativeProfile);
  if (nativeProfile && value.transport !== 'native') {
    throw new Error('execution.nativeProfile requires native transport');
  }
  return nativeProfile;
}

export function assertPRExecutionProfile(value: unknown): asserts value is PRExecutionProfile {
  record(value, 'execution');
  if ('slotPolicy' in value === 'workspacePolicy' in value) {
    throw new Error('execution must specify exactly one of slotPolicy or workspacePolicy');
  }
  const workspace = 'workspacePolicy' in value;
  fields(
    value,
    workspace
      ? ['workspacePolicy', 'models', 'transport', 'nativeProfile', 'repairTier']
      : ['slotPolicy', 'models'],
    'execution',
  );
  const nativeProfile = workspace ? assertWorkspaceExecutionOptions(value) : undefined;
  const policyPath = workspace ? 'execution.workspacePolicy' : 'execution.slotPolicy';
  const policy = workspace ? value.workspacePolicy : value.slotPolicy;
  record(policy, policyPath);
  const exactField = workspace ? 'machine' : 'slotId';
  const poolField = workspace ? 'allowedMachines' : 'allowedSlots';
  let targets: string[] | undefined;
  if (policy.kind === 'exact') {
    fields(policy, ['kind', exactField], policyPath);
    const target = policy[exactField];
    text(target, `${policyPath}.${exactField}`);
    targets = [target];
  } else if (policy.kind === 'pool') {
    fields(policy, ['kind', poolField], policyPath);
    const allowed = policy[poolField];
    if (!workspace || allowed !== undefined) {
      strings(allowed, `${policyPath}.${poolField}`);
      targets = allowed;
    }
  } else {
    throw new Error(`${policyPath}.kind must be exact or pool`);
  }
  if (!Array.isArray(value.models) || value.models.length === 0 || value.models.length > 20) {
    throw new Error('execution.models must contain 1 to 20 alternatives');
  }
  for (const model of value.models) {
    record(model, 'execution.models[]');
    fields(model, ['runner', 'model', 'effort', 'mode', poolField], 'execution.models[]');
    text(model.runner, 'model.runner');
    if (model.model !== null) text(model.model, 'model.model');
    if (nativeProfile && nativeProfile.runner !== model.runner) {
      throw new Error('execution.nativeProfile must match every execution model runner');
    }
    if (model.effort !== null) text(model.effort, 'model.effort');
    if (model.mode !== 'warm' && model.mode !== 'cold')
      throw new Error('model.mode must be warm or cold');
    const allowed = model[poolField];
    if (allowed !== undefined) {
      strings(allowed, `model.${poolField}`);
      if (targets && allowed.some((target) => !targets.includes(target))) {
        throw new Error(`model.${poolField} must be within ${policyPath}`);
      }
    }
  }
}

export function assertPRSourceAccount(value: unknown): asserts value is PRSourceAccount {
  record(value, 'account');
  fields(value, ['host', 'login'], 'account');
  text(value.host, 'account.host');
  text(value.login, 'account.login');
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(value.login))
    throw new Error('account.login must be a GitHub login');
}

export function assertPRSlotExecutionProfile(
  value: unknown,
): asserts value is PRSlotExecutionProfile {
  assertPRExecutionProfile(value);
  if (isPRWorkspaceExecutionProfile(value)) {
    throw new Error('execution must use a slot policy');
  }
}

export function assertPRRepairExecutionProfile(
  value: unknown,
): asserts value is PRRepairExecutionProfile {
  assertPRExecutionProfile(value);
  if (isPRWorkspaceExecutionProfile(value) && !value.repairTier) {
    throw new Error('execution must use a slot policy or an explicit repairTier workspace profile');
  }
}

export function assertPRMonitorPolicy(value: unknown): asserts value is PRMonitorPolicy {
  record(value, 'policy');
  if (value.mode === 'notify-only') fields(value, ['mode'], 'policy');
  else if (value.mode === 'automatic-repair') {
    fields(value, ['mode', 'execution', 'defaultTier'], 'policy');
    assertPRRepairExecutionProfile(value.execution);
    if (
      value.defaultTier !== undefined &&
      value.defaultTier !== 'tier-a' &&
      value.defaultTier !== 'tier-b' &&
      value.defaultTier !== 'tier-c'
    ) {
      throw new Error('policy.defaultTier must be tier-a, tier-b, or tier-c');
    }
  } else throw new Error('policy.mode must be notify-only or automatic-repair');
}

export function assertPRMonitorConfig(value: unknown): asserts value is PRMonitorConfig {
  record(value, 'monitor');
  fields(
    value,
    [
      'pr',
      'account',
      'project',
      'teamId',
      'policy',
      'pollIntervalMs',
      'watchedChecks',
      'automaticAttemptLimit',
      'cooldownMs',
    ],
    'monitor',
  );
  assertMonitoredPRIdentity(value.pr);
  assertPRSourceAccount(value.account);
  if (value.account.host.toLowerCase() !== value.pr.host.toLowerCase()) {
    throw new Error('account.host must match the PR host');
  }
  if (value.project !== undefined) text(value.project, 'monitor.project');
  if (value.teamId !== undefined) text(value.teamId, 'monitor.teamId');
  assertPRMonitorPolicy(value.policy);
  if (value.policy.mode === 'automatic-repair') text(value.project, 'monitor.project');
  integer(value.pollIntervalMs, 60_000, 86_400_000, 'monitor.pollIntervalMs');
  strings(value.watchedChecks, 'monitor.watchedChecks', true);
  integer(value.automaticAttemptLimit, 1, 10, 'monitor.automaticAttemptLimit');
  integer(value.cooldownMs, 60_000, 86_400_000, 'monitor.cooldownMs');
}

export function isUnboundWorkspacePool(
  profile: PRExecutionProfile,
): profile is PRWorkspaceExecutionProfile {
  return (
    isPRWorkspaceExecutionProfile(profile) &&
    profile.workspacePolicy.kind === 'pool' &&
    profile.workspacePolicy.allowedMachines === undefined
  );
}

export function workspacePolicyMachines(
  policy: PRWorkspaceExecutionProfile['workspacePolicy'],
): string[] | undefined {
  return policy.kind === 'exact' ? [policy.machine] : policy.allowedMachines;
}

export function workspacePolicyTargetLabel(
  policy: PRWorkspaceExecutionProfile['workspacePolicy'],
): string {
  return workspacePolicyMachines(policy)?.join(', ') ?? 'Configured pool';
}

/** Omitted transport follows the gateway `config.sessionTransport` default at launch. */
export function workspaceTransportLabel(transport: WorkerTransport | undefined): string {
  if (transport === 'native') return 'Farmslot Chat';
  return transport === 'tmux' ? 'CLI Terminal' : 'Gateway default transport';
}

/** True only when a workspace profile omits its transport, so its review needs the operator default. */
export function executionNeedsDefaultReviewTransport(
  profiles: readonly PRExecutionProfile[],
): boolean {
  return profiles.some(
    (profile) => isPRWorkspaceExecutionProfile(profile) && profile.transport === undefined,
  );
}

/** Pool authority comes only from the configured registry, never node discovery or a pack. */
export function bindPRExecutionProfileToPool<T extends PRExecutionProfile>(
  profile: T,
  registeredMachines: readonly string[],
): T {
  assertPRExecutionProfile(profile);
  if (!isPRWorkspaceExecutionProfile(profile)) return profile;
  const registered = new Set(registeredMachines.filter((machine) => machine.trim()));
  const declared = workspacePolicyMachines(profile.workspacePolicy) ?? [...registered];
  const machines = declared.filter((machine) => registered.has(machine));
  if (!machines.length)
    throw new Error('Workspace execution has no machines in the configured pool registry');
  const bound = structuredClone(profile);
  bound.workspacePolicy =
    profile.workspacePolicy.kind === 'exact'
      ? { ...profile.workspacePolicy }
      : { kind: 'pool', allowedMachines: machines };
  bound.models = profile.models.flatMap((model) => {
    if (!model.allowedMachines) return [{ ...model }];
    const allowedMachines = model.allowedMachines.filter((machine) => machines.includes(machine));
    return allowedMachines.length ? [{ ...model, allowedMachines }] : [];
  });
  if (!bound.models.length)
    throw new Error('Workspace models have no machines in the configured pool registry');
  assertPRExecutionProfile(bound);
  return bound;
}

/** Picks the transport of a workspace choice whose profile names none, per runner. */
export type PRDefaultTransport = (runner: string) => WorkerTransport;

/**
 * Preserve declared preference order; the queue still owns availability and admission.
 * `defaultTransport` fills workspace choices whose profile omits a transport.
 */
export function prExecutionChoices(
  profile: PRSlotExecutionProfile,
  defaultTransport?: PRDefaultTransport,
): PRSlotExecutionChoice[];
export function prExecutionChoices(
  profile: PRWorkspaceExecutionProfile,
  defaultTransport?: PRDefaultTransport,
): PRWorkspaceExecutionChoice[];
export function prExecutionChoices(
  profile: PRExecutionProfile,
  defaultTransport?: PRDefaultTransport,
): PRExecutionChoice[];
export function prExecutionChoices(
  profile: PRExecutionProfile,
  defaultTransport?: PRDefaultTransport,
): PRExecutionChoice[] {
  assertPRExecutionProfile(profile);
  if (isPRWorkspaceExecutionProfile(profile)) {
    const machines = workspacePolicyMachines(profile.workspacePolicy);
    if (!machines)
      throw new Error('Workspace pool execution must be bound to the configured pool registry');
    return profile.models.flatMap((model) =>
      machines
        .filter((machine) => !model.allowedMachines || model.allowedMachines.includes(machine))
        .map((machine) => {
          const transport = profile.transport ?? defaultTransport?.(model.runner);
          return {
            machine,
            runner: model.runner,
            model: model.model,
            effort: model.effort,
            mode: model.mode,
            ...(transport === undefined ? {} : { transport }),
            ...(profile.nativeProfile === undefined
              ? {}
              : { nativeProfile: { ...profile.nativeProfile } }),
          };
        }),
    );
  }
  const slots =
    profile.slotPolicy.kind === 'exact'
      ? [profile.slotPolicy.slotId]
      : profile.slotPolicy.allowedSlots;
  return profile.models.flatMap((model) =>
    slots
      .filter((slot) => !model.allowedSlots || model.allowedSlots.includes(slot))
      .map((slotId) => ({
        slotId,
        runner: model.runner,
        model: model.model,
        effort: model.effort,
        mode: model.mode,
      })),
  );
}

/** Overlapping rule constraints intersect; they can never broaden another rule's authority. */
export function intersectPRExecutionProfiles(
  profiles: PRSlotExecutionProfile[],
  defaultTransport?: PRDefaultTransport,
): PRSlotExecutionChoice[];
export function intersectPRExecutionProfiles(
  profiles: PRWorkspaceExecutionProfile[],
  defaultTransport?: PRDefaultTransport,
): PRWorkspaceExecutionChoice[];
export function intersectPRExecutionProfiles(
  profiles: PRExecutionProfile[],
  defaultTransport?: PRDefaultTransport,
): PRExecutionChoice[];
export function intersectPRExecutionProfiles(
  profiles: PRExecutionProfile[],
  defaultTransport?: PRDefaultTransport,
): PRExecutionChoice[] {
  const choices = profiles.map((profile) => prExecutionChoices(profile, defaultTransport));
  return (choices[0] ?? []).filter((choice) =>
    choices.every((other) =>
      other.some(
        (candidate) =>
          (isPRWorkspaceExecutionChoice(choice)
            ? isPRWorkspaceExecutionChoice(candidate) &&
              candidate.machine === choice.machine &&
              (candidate.transport ?? 'tmux') === (choice.transport ?? 'tmux') &&
              sameNativeProfileReference(candidate.nativeProfile, choice.nativeProfile)
            : !isPRWorkspaceExecutionChoice(candidate) && candidate.slotId === choice.slotId) &&
          candidate.runner === choice.runner &&
          candidate.mode === choice.mode &&
          candidate.model === choice.model &&
          candidate.effort === choice.effort,
      ),
    ),
  );
}

export function isPRWorkspaceExecutionProfile(
  profile: PRExecutionProfile,
): profile is PRWorkspaceExecutionProfile {
  return profile.workspacePolicy !== undefined;
}

export function isPRWorkspaceExecutionChoice(
  choice: PRExecutionChoice,
): choice is PRWorkspaceExecutionChoice {
  return choice.machine !== undefined;
}

function positiveGuardrailInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${field} must be a positive integer`);
  }
  return value;
}

function parseCheckTierRule(entry: unknown, field: string): PRRepairCheckRule {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`${field} must be an object`);
  }
  const r = entry as Record<string, unknown>;
  const tier = r.tier;
  if (tier !== 'tier-a' && tier !== 'tier-b' && tier !== 'tier-c') {
    throw new Error(`${field}.tier must be tier-a, tier-b, or tier-c`);
  }
  const checkName = r.checkName ?? r.check_name;
  if (typeof checkName !== 'string' || !checkName.trim()) {
    throw new Error(`${field}.checkName must be a non-empty string`);
  }
  return { checkName: checkName.trim(), tier };
}

/** Decode and validate project `prRepair` / `pr_repair` guardrails and structured check-tier rules. */
export function normalizeProjectPRRepairGuardrails(
  raw: unknown,
  sourcePath = 'prRepair',
): PRRepairResourceGuardrails | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${sourcePath}: prRepair must be an object`);
  }
  const obj = raw as Record<string, unknown>;
  const out: PRRepairResourceGuardrails = {};
  const maxConcurrent = obj.maxConcurrentLightRepairs ?? obj.max_concurrent_light_repairs;
  if (maxConcurrent !== undefined) {
    out.maxConcurrentLightRepairs = positiveGuardrailInt(
      maxConcurrent,
      `${sourcePath}.prRepair.maxConcurrentLightRepairs`,
    );
  }
  const maxRetained = obj.maxRetainedWorktrees ?? obj.max_retained_worktrees;
  if (maxRetained !== undefined) {
    out.maxRetainedWorktrees = positiveGuardrailInt(
      maxRetained,
      `${sourcePath}.prRepair.maxRetainedWorktrees`,
    );
  }
  const maxDisk = obj.maxDiskBudgetBytes ?? obj.max_disk_budget_bytes;
  if (maxDisk !== undefined) {
    out.maxDiskBudgetBytes = positiveGuardrailInt(
      maxDisk,
      `${sourcePath}.prRepair.maxDiskBudgetBytes`,
    );
  }
  const idleTtl = obj.idleTtlMs ?? obj.idle_ttl_ms;
  if (idleTtl !== undefined) {
    out.idleTtlMs = positiveGuardrailInt(idleTtl, `${sourcePath}.prRepair.idleTtlMs`);
  }
  const allowTierB = obj.allowTierB ?? obj.allow_tier_b;
  if (allowTierB !== undefined) {
    if (typeof allowTierB !== 'boolean') {
      throw new Error(`${sourcePath}.prRepair.allowTierB must be a boolean`);
    }
    out.allowTierB = allowTierB;
  }
  const sharedCache = obj.tierBSharedCachePath ?? obj.tier_b_shared_cache_path;
  if (sharedCache !== undefined) {
    if (typeof sharedCache !== 'string' || !sharedCache.trim()) {
      throw new Error(`${sourcePath}.prRepair.tierBSharedCachePath must be a non-empty string`);
    }
    out.tierBSharedCachePath = sharedCache.trim();
  }
  const rawRules = obj.checkTierRules ?? obj.check_tier_rules;
  if (rawRules !== undefined) {
    if (!Array.isArray(rawRules)) {
      throw new Error(`${sourcePath}.prRepair.checkTierRules must be an array`);
    }
    out.checkTierRules = rawRules.map((entry, idx) =>
      parseCheckTierRule(entry, `${sourcePath}.prRepair.checkTierRules[${idx}]`),
    );
  }
  return out;
}
