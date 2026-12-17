import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  bindPRExecutionProfileToPool,
  intersectPRExecutionProfiles,
  isPRWorkspaceExecutionChoice,
  isPRWorkspaceExecutionProfile,
  isTerminalRunStatus,
  isUnboundWorkspacePool,
  monitoredPRKey,
  type PressureAdmissionDecision,
  type PRExecutionChoice,
  type PRExecutionProfile,
  type PRMonitor,
  type PRMonitorRepair,
  type PRRepairResourceGuardrails,
  type PRRepairTier,
  type PRSlotExecutionChoice,
  type PRWorkspaceExecutionChoice,
  type QueueItem,
  resolveRepairTier,
  type Run,
} from '@farmslot/protocol';
import { workerModelFromSelection } from '@farmslot/review-dispatch';

import { GatewayMethodError } from '../core/method-error.js';
import { farmslotRoot, loadPoolConfigs, loadProjectConfig } from '../fleet/state.js';
import { isKnownRunner, runnerSupportsEffort, runnerSupportsModel } from '../runners/registry.js';
import { getAllRuns } from '../runs/store.js';

import { isGatewayLocalMachine } from './repair-git.js';
import {
  evaluateLightRepairAdmission,
  type ResolvedPRRepairGuardrails,
  resolvePressureForMachine,
  setRepairWorkspacePressureProvider,
} from './repair-plan.js';
import { listRepairWorkspacesOnDisk } from './repair-workspace.js';

export {
  evaluateLightRepairAdmission,
  resolvePressureForMachine,
  setRepairWorkspacePressureProvider,
};

export function buildTierRepairInstructions(
  monitor: Pick<PRMonitor, 'config' | 'incidents' | 'observation'>,
  incidentIds: readonly string[],
  tier: PRRepairTier,
): string {
  const headBranch = monitor.observation?.repairAccess?.headBranch ?? '<pr-branch>';
  const incidentLines = monitor.incidents
    .filter((incident) => incidentIds.includes(incident.id))
    .map((incident) => `${incident.id}: ${incident.signal.summary}\n${incident.signal.url}`)
    .join('\n');
  const common = `The Farmslot host pipeline will inspect, commit, and atomically push your working-tree diff to ${headBranch}.\nHandle these observed PR incidents without changing monitoring policy:\n${incidentLines}`;
  if (tier === 'tier-a') {
    return `Repair tier: Tier A (zero-install detached-HEAD worktree).\nConstraints: Edit files inside the checkout only. Do NOT run yarn install, npm ci, pod install, gradle builds, simulators, dev servers, git commit, or git push.\nRely on remote CI for full verification. If runtime/UI proof is required, stop and escalate to Tier C.\n${common}`;
  }
  if (tier === 'tier-b') {
    return `Repair tier: Tier B (shared-cache / CoW detached-HEAD worktree).\nConstraints: Edit files inside the checkout and use pre-linked shared cache or CoW dependencies for fast lint/typecheck/unit checks only. Do NOT boot simulators, emulators, Metro dev servers, git commit, or git push.\n${common}`;
  }
  return `Repair tier: Tier C (full-slot escalation).\nHandle these observed PR incidents without changing monitoring policy:\n${incidentLines}`;
}

export function repairSelectionKey(
  item: Pick<QueueItem, 'slotId' | 'reviewWorkspaceTarget'>,
  runner: string,
  model: string | null,
  effort: string | null,
): string {
  const target = item.reviewWorkspaceTarget?.machine
    ? `workspace:${item.reviewWorkspaceTarget.machine}`
    : `slot:${item.slotId ?? ''}`;
  return JSON.stringify([target, runner, model, effort]);
}

export function choiceSelectionKey(choice: PRExecutionChoice): string {
  const execution = workerModelFromSelection(choice);
  const target = isPRWorkspaceExecutionChoice(choice)
    ? `workspace:${choice.machine}`
    : `slot:${choice.slotId}`;
  return JSON.stringify([target, execution.runner, execution.model, execution.effort]);
}

export function queuedRepairPlacementDiffers(
  queued: QueueItem,
  choices: readonly PRExecutionChoice[],
): boolean {
  const primary = choices[0];
  if (!primary) return true;
  const wantsWorkspace = isPRWorkspaceExecutionChoice(primary);
  if (Boolean(queued.reviewWorkspaceTarget) !== wantsWorkspace) return true;
  if (wantsWorkspace) {
    if (queued.reviewWorkspaceTarget?.machine !== primary.machine) return true;
    const queuedKey = repairSelectionKey(
      queued,
      queued.runner ?? '',
      queued.model ?? null,
      queued.effort ?? null,
    );
    return !choices.some((choice) => choiceSelectionKey(choice) === queuedKey);
  }
  const expectedSlots = [
    ...new Set(
      choices
        .filter((entry): entry is PRSlotExecutionChoice => !isPRWorkspaceExecutionChoice(entry))
        .map((entry) => entry.slotId),
    ),
  ];
  return !isDeepStrictEqual(queued.allowedSlots ?? [], expectedSlots);
}

export interface OffSlotPRRepairAdmissionInput {
  project: string;
  machine: string;
  runner: string;
  model: string;
  effort?: string;
  tier?: PRRepairTier;
  rootDir?: string;
  pressure?: PressureAdmissionDecision;
}
export interface OffSlotPRRepairAdmission {
  machine: string;
  executionNodeId: 'local';
  project: NonNullable<Awaited<ReturnType<typeof loadProjectConfig>>>;
  tier: Extract<PRRepairTier, 'tier-a' | 'tier-b'>;
  guardrails: ResolvedPRRepairGuardrails;
  pressure: PressureAdmissionDecision;
}
export { isGatewayLocalMachine };
export const resolveExecutionNodeIdForMachine = (_machine: string): 'local' => 'local';

export function countActiveLightRepairsOnMachine(machine: string, excludingRunId?: string): number {
  return getAllRuns().filter(
    (run) =>
      run.id !== excludingRunId &&
      !isTerminalRunStatus(run.status) &&
      run.flowType === 'pr-complete' &&
      run.prWork?.kind === 'repair' &&
      run.reviewWorkspaceTarget?.machine === machine,
  ).length;
}

export async function inspectOffSlotPRRepairTarget(
  input: OffSlotPRRepairAdmissionInput,
  _ownerId: string,
  excludingRunId?: string,
): Promise<OffSlotPRRepairAdmission> {
  const pools = await loadPoolConfigs();
  const pool = pools.find((entry) => entry.machine === input.machine);
  if (!pool) {
    throw new GatewayMethodError(
      'REVIEW_WORKSPACE_NEEDS_CONFIGURATION',
      `${input.machine}: machine is not in the configured pool registry`,
    );
  }
  if (!isGatewayLocalMachine(pool)) {
    throw new GatewayMethodError(
      'REVIEW_WORKSPACE_NEEDS_CONFIGURATION',
      `${input.machine}: off-slot Tier A/B repair is only supported on the gateway host (local); escalate to full-slot placement for remote machines`,
    );
  }
  const project = await loadProjectConfig(input.project);
  if (!project?.ci?.repo) {
    throw new GatewayMethodError(
      'REVIEW_WORKSPACE_NEEDS_CONFIGURATION',
      `Project "${input.project}" has no configured PR repository for off-slot repair`,
    );
  }
  const selection = workerModelFromSelection({
    runner: input.runner,
    model: input.model,
    effort: input.effort ?? null,
    mode: 'cold',
  });
  if (
    !isKnownRunner(input.runner) ||
    !runnerSupportsModel(input.runner, input.model) ||
    !runnerSupportsEffort(input.runner, selection.model, selection.effort ?? undefined)
  ) {
    throw new GatewayMethodError(
      'REVIEW_WORKSPACE_NEEDS_CONFIGURATION',
      `${input.runner}/${input.model}: unsupported runner, model, or effort`,
    );
  }
  if (input.tier === 'tier-c') {
    throw new GatewayMethodError(
      'REVIEW_WORKSPACE_NEEDS_CONFIGURATION',
      'Tier C repairs require a full slot and cannot be admitted to an off-slot workspace',
    );
  }
  const tier: Extract<PRRepairTier, 'tier-a' | 'tier-b'> =
    input.tier === 'tier-b' ? 'tier-b' : 'tier-a';
  const pressure = resolvePressureForMachine(pool.machine, input.pressure);
  const rootDir = input.rootDir ?? path.resolve(farmslotRoot(), '.pr-repair-workspaces');
  const existing = (await listRepairWorkspacesOnDisk(rootDir)).filter(
    (entry) => !entry.meta || entry.meta.machine === pool.machine,
  );
  const verdict = evaluateLightRepairAdmission({
    machine: pool.machine,
    tier,
    activeLightRepairs: countActiveLightRepairsOnMachine(pool.machine, excludingRunId),
    retainedWorktreeCount: existing.length,
    retainedDiskBytes: existing.reduce((sum, entry) => sum + entry.diskBytes, 0),
    guardrails: project.prRepair,
    pressure,
  });
  if (!verdict.allowed) {
    const code =
      verdict.code === 'HOST_PRESSURE'
        ? 'REVIEW_WORKSPACE_PRESSURE'
        : verdict.code === 'TIER_B_DISABLED'
          ? 'REVIEW_WORKSPACE_NEEDS_CONFIGURATION'
          : 'REVIEW_WORKSPACE_CAPACITY';
    throw new GatewayMethodError(code, verdict.reason);
  }
  return {
    machine: pool.machine,
    executionNodeId: resolveExecutionNodeIdForMachine(pool.machine),
    project,
    tier,
    guardrails: verdict.guardrails,
    pressure: pressure!,
  };
}

export async function admitOffSlotRepairQueueChoice(
  item: Pick<QueueItem, 'project'>,
  choice: Pick<PRWorkspaceExecutionChoice, 'machine' | 'runner'>,
  execution: { model: string; effort: string | null },
  ownerId: string,
): Promise<OffSlotPRRepairAdmission> {
  return inspectOffSlotPRRepairTarget(
    {
      project: item.project,
      machine: choice.machine,
      runner: choice.runner,
      model: execution.model,
      effort: execution.effort ?? undefined,
    },
    ownerId,
  );
}

export async function resolveWorkspaceRepairExecution(
  profiles: PRExecutionProfile[],
): Promise<{ choices: PRExecutionChoice[]; errors: string[]; pinnedSlotSelection?: boolean }> {
  const pools = await loadPoolConfigs();
  const machines = pools.map((entry) => entry.machine);
  let boundProfiles: PRExecutionProfile[];
  try {
    boundProfiles = profiles.some(isUnboundWorkspacePool)
      ? profiles.map((profile) => bindPRExecutionProfileToPool(profile, machines))
      : profiles;
  } catch (error) {
    return {
      choices: [],
      errors: [error instanceof Error ? error.message : String(error)],
      pinnedSlotSelection: false,
    };
  }
  const choices = intersectPRExecutionProfiles(boundProfiles);
  const supported: PRExecutionChoice[] = [];
  const errors: string[] = [];
  for (const choice of choices) {
    if (!isPRWorkspaceExecutionChoice(choice)) continue;
    const pool = pools.find((entry) => entry.machine === choice.machine);
    if (!pool) {
      errors.push(`${choice.machine}: machine is not in the configured pool registry`);
      continue;
    }
    if (!isGatewayLocalMachine(pool)) {
      errors.push(
        `${choice.machine}: off-slot Tier A/B repair requires the gateway host (local); use full-slot placement for remote machines`,
      );
      continue;
    }
    const model = workerModelFromSelection(choice);
    if (
      !isKnownRunner(choice.runner) ||
      choice.model === 'unknown' ||
      !runnerSupportsModel(choice.runner, choice.model) ||
      !runnerSupportsEffort(choice.runner, model.model, model.effort ?? undefined)
    ) {
      errors.push(`${choice.runner}/${choice.model}: unsupported runner, model, or effort`);
      continue;
    }
    const pressure = resolvePressureForMachine(choice.machine);
    if (pressure?.outcome === 'rejected') {
      errors.push(`${choice.machine}: host pressure prevents off-slot PR repair`);
      continue;
    }
    supported.push(choice);
  }
  return {
    choices: supported,
    errors: supported.length ? [] : errors,
    pinnedSlotSelection: false,
  };
}

export function repairRunRevisionsFor(runs: readonly Run[]): Map<string, string> {
  const revisions = new Map<string, string[]>();
  for (const run of runs) {
    if (run.prWork?.kind !== 'repair') continue;
    const key = monitoredPRKey(run.prWork.pr);
    const values = revisions.get(key) ?? [];
    values.push(
      JSON.stringify([
        run.id,
        run.status,
        run.completedAt,
        run.engineState?.operatorForceCompleted,
      ]),
    );
    revisions.set(key, values);
  }
  return new Map([...revisions].map(([key, values]) => [key, JSON.stringify(values.sort())]));
}

export function repairFingerprint(monitor: PRMonitor, repair: PRMonitorRepair): string {
  const incidents = monitor.incidents
    .filter((item) => repair.incidentIds.includes(item.id))
    .map((item) => [
      item.id,
      item.resolvedAt,
      item.handledAt,
      item.resumeCondition,
      item.attemptCount,
      item.snoozedUntil,
      item.lastAttemptAt,
    ]);
  return createHash('sha256')
    .update(
      JSON.stringify([
        monitor.lifecycle,
        monitor.config,
        monitor.observationError,
        monitor.observation?.headSha,
        monitor.observation?.repairAccess,
        repair,
        incidents,
      ]),
    )
    .digest('hex');
}

export function buildRepairQueueItemParams(params: {
  monitor: PRMonitor;
  repair: PRMonitorRepair;
  workId: string;
  choices: PRExecutionChoice[];
}): Omit<Parameters<typeof import('../backlog/dispatch-queue.js').addItem>[0], 'priority'> {
  const { monitor, repair, workId, choices } = params;
  const choice = choices[0]!;
  const tier: PRRepairTier = resolveRepairTier(repair);
  const modelParts = workerModelFromSelection(choice);
  const initialContext = buildTierRepairInstructions(monitor, repair.incidentIds, tier);
  const base = {
    prWork: {
      kind: 'repair' as const,
      id: workId,
      sourceId: monitor.id,
      pr: monitor.config.pr,
      headSha: repair.headSha,
      incidentIds: [...repair.incidentIds],
    },
    flowType: 'pr-complete' as const,
    project: repair.project,
    ticketOrPr: `${monitor.config.pr.repo}#${monitor.config.pr.number}`,
    runner: choice.runner,
    model: modelParts.model,
    effort: modelParts.effort ?? undefined,
    autoDispatch: false,
    initialContext,
  };
  if (isPRWorkspaceExecutionChoice(choice)) {
    return { ...base, reviewWorkspaceTarget: { machine: choice.machine } };
  }
  const slotChoices = choices.filter(
    (entry): entry is PRSlotExecutionChoice => !isPRWorkspaceExecutionChoice(entry),
  );
  return { ...base, allowedSlots: [...new Set(slotChoices.map((entry) => entry.slotId))] };
}

function repairTargetsMachine(
  monitor: PRMonitor,
  entry: PRMonitorRepair,
  machine: string,
  queue: readonly QueueItem[],
  runs: readonly Run[],
): boolean {
  if (!isPRWorkspaceExecutionProfile(entry.execution)) return false;
  if (
    monitor.repairWorkspace?.machine === machine &&
    entry.workspaceId === monitor.repairWorkspace.workspaceId
  ) {
    return true;
  }
  const queuedItem = queue.find((item) => item.prWork?.id === `repair:${entry.id}`);
  if (queuedItem?.reviewWorkspaceTarget?.machine) {
    return queuedItem.reviewWorkspaceTarget.machine === machine;
  }
  const linkedRun = entry.runId ? runs.find((run) => run.id === entry.runId) : undefined;
  if (linkedRun?.reviewWorkspaceTarget?.machine) {
    return linkedRun.reviewWorkspaceTarget.machine === machine;
  }
  const policy = entry.execution.workspacePolicy;
  if (policy.kind === 'exact') return policy.machine === machine;
  if (policy.allowedMachines?.length) return policy.allowedMachines.includes(machine);
  return monitor.repairWorkspace?.machine === machine;
}

export function checkLightRepairGuardrailsForChoices(params: {
  monitors: readonly PRMonitor[];
  repair: PRMonitorRepair;
  choices: readonly PRExecutionChoice[];
  guardrails?: PRRepairResourceGuardrails;
  queue?: readonly QueueItem[];
  runs?: readonly Run[];
  pressure?: PressureAdmissionDecision;
}): string | undefined {
  if (!isPRWorkspaceExecutionProfile(params.repair.execution)) return undefined;
  const workspaceChoice = params.choices.find((entry): entry is PRWorkspaceExecutionChoice =>
    isPRWorkspaceExecutionChoice(entry),
  );
  if (!workspaceChoice) return undefined;
  const tier = resolveRepairTier(params.repair);
  if (tier === 'tier-c') {
    return 'Tier C repair requires full-slot placement; escalate from workspace profile to a full slot';
  }
  const queue = params.queue ?? [];
  const runs = params.runs ?? [];
  const activeLightRepairs = params.monitors.filter((monitor) =>
    (monitor.repairs ?? []).some(
      (entry) =>
        entry.id !== params.repair.id &&
        (entry.state === 'running' || entry.state === 'queued') &&
        repairTargetsMachine(monitor, entry, workspaceChoice.machine, queue, runs),
    ),
  ).length;
  const retained = params.monitors.filter(
    (monitor) =>
      monitor.repairWorkspace &&
      monitor.repairWorkspace.state !== 'pruned' &&
      monitor.repairWorkspace.machine === workspaceChoice.machine,
  );
  const retainedDiskBytes = retained.reduce(
    (sum, monitor) => sum + (monitor.repairWorkspace?.diskBytes ?? 0),
    0,
  );
  const verdict = evaluateLightRepairAdmission({
    machine: workspaceChoice.machine,
    tier,
    activeLightRepairs,
    retainedWorktreeCount: retained.length,
    retainedDiskBytes,
    guardrails: params.guardrails,
    pressure: params.pressure,
  });
  return verdict.allowed ? undefined : verdict.reason;
}

export function filterRepairChoicesForTier<
  T extends { choices: PRExecutionChoice[]; errors: string[]; pinnedSlotSelection?: boolean },
>(repair: PRMonitorRepair, result: T): T {
  if (resolveRepairTier(repair) !== 'tier-c') return result;
  const slotOnly = result.choices.filter((choice) => !isPRWorkspaceExecutionChoice(choice));
  return {
    ...result,
    choices: slotOnly,
    errors: slotOnly.length
      ? []
      : result.errors.length
        ? result.errors
        : [
            'Tier C repair requires full-slot placement; escalate from workspace profile to a full slot',
          ],
  };
}
