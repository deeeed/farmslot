import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type CopilotCheckoutIdentity,
  type CopilotWorkloadSnapshot,
  GLOBAL_CHAT_SESSION_ID,
  type NativeSessionTargetParams,
  type OperatorSnapshotResult,
  type Run,
  type SlotHealth,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { listItems } from '../backlog/dispatch-queue.js';
import { loadMemory } from '../chat/chat-memory.js';
import { readObserverEvidence } from '../chat/copilot-observer.js';
import { readLastScreenEvidence } from '../chat/screen-evidence.js';
import { getActiveResources } from '../fleet/resource-manager.js';
import { getCachedFleet, loadProjectConfigs, observedProjectPackRoot } from '../fleet/state.js';
import { operatorSnapshot } from '../methods/operator.js';
import { getAllRuns } from '../runs/store.js';

import { redactCopilotValue } from './session-store.js';

export interface CopilotProjectTopology {
  name: string;
  repoIdentity?: string;
  defaultBranch: string;
  ciRepo?: string;
  packRoot?: string;
  configPath?: string;
  worktreeBase?: string;
  runtimeDir: string;
  artifactDir: string;
  slots: Array<{
    slot: string;
    machine: string;
    repo?: string;
    branch: string;
    health: SlotHealth | string;
  }>;
  healthChecks: string[];
  defaults: Record<string, { runner: string; model: string; effort?: string }>;
}

/** Strip embedded HTTP(S) credentials before writing any remote identity into the bootstrap brief. */
export function sanitizeRepoIdentity(repoUrl: string | undefined): string | undefined {
  const trimmed = repoUrl?.trim();
  if (!trimmed) return undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      parsed.username = '';
      parsed.password = '';
      return parsed.toString();
    } catch {
      return undefined;
    }
  }
  return trimmed;
}

export interface CopilotMonitoringPaths {
  home: string;
  logsDir: string;
  extraLogDirs: string[];
  runArchiveDir: string;
  copilotRuntimeDir: string;
  projectsDir: string;
  poolDir: string;
}

export interface CopilotBootstrapInput {
  generatedAt: string;
  runtime: {
    runner: string;
    model: string;
    safetyTier: string;
    nativeSession?: NativeSessionTargetParams;
  };
  checkout: CopilotCheckoutIdentity;
  operator: OperatorSnapshotResult;
  screenEvidence: unknown;
  observerEvidence: unknown;
  savedMemory: string;
  runs: readonly Run[];
  workload: CopilotWorkloadSnapshot;
  backlog: unknown;
  roadmap: string;
  cadence: Record<string, unknown>;
  projectsTopology?: readonly CopilotProjectTopology[];
  monitoringPaths?: CopilotMonitoringPaths;
}

function section(title: string, value: unknown): string {
  const redacted = redactCopilotValue(value);
  return `## ${title}\n${typeof redacted === 'string' ? redacted : JSON.stringify(redacted, null, 2)}`;
}

export function buildCopilotBootstrapBrief(input: CopilotBootstrapInput): string {
  const roleInventory = input.runs.flatMap((run) =>
    (run.agentContexts ?? []).map((context) => ({
      runId: run.id,
      flowType: run.flowType,
      reviewValidationDepth: run.reviewValidationDepth,
      role: context.role,
      status: context.status,
      hostSlot: context.slotId,
      target: context.target?.target,
      runner: context.runner,
      model: context.model,
    })),
  );
  const prReviewState = input.runs
    .filter((run) => run.prNumber || run.flowType === 'review-pr')
    .map((run) => ({
      runId: run.id,
      flowType: run.flowType,
      prNumber: run.prNumber,
      prState: run.prState,
      reviewMode: run.reviewMode,
      reviewValidationDepth: run.reviewValidationDepth,
      publishGate: run.engineState?.publishGate,
    }));
  const recipeActivity = input.runs.flatMap((run) =>
    run.steps
      .filter((step) => step.name.toLowerCase().includes('recipe'))
      .map((step) => ({ runId: run.id, flowType: run.flowType, ...step })),
  );
  const prepareActivity = input.runs.flatMap((run) =>
    run.steps
      .filter((step) => step.name.toLowerCase().includes('prepare'))
      .map((step) => ({ runId: run.id, flowType: run.flowType, ...step })),
  );

  return [
    '# Gateway Co-Pilot Agent Runtime Bootstrap',
    `Generated deterministically at ${input.generatedAt}. This is context, not authorization.`,
    section('Runtime identity', input.runtime),
    section('Authority rules', {
      defaultTier: 'sandboxed',
      dangerousContainment:
        'same-user dangerous access is audited governance, not hard containment',
      forbiddenImplicitActions: [
        'gate approval',
        'publication',
        'merge',
        'release',
        'deletion',
        'cancellation',
        'backlog dispatch',
        'dispatch expansion',
        'subagent fan-out',
      ],
      structuredProductActions:
        'Use explicit existing Gateway methods and confirmation flows only.',
      authorityDependency: 'ADR-051 and its containment follow-up.',
    }),
    section('Checkout state', input.checkout),
    section('Orchestrator diagnostic playbook', {
      role: 'Always-on Farmslot orchestrator monitoring projects, runs, slots, logs, and farm configuration.',
      workflow: [
        'Use the Farm and project monitoring map below to locate each project repo, slot worktrees, pack source root, and project.json config path before guessing paths.',
        'When diagnosing failing runs, stalled workers, or unhealthy slots, correlate run status with worker task directories, gateway/node logs under Monitoring paths, and health checks.',
        'When diagnosing misconfigured projects, packs, or readiness failures, inspect the project configPath (project.json), pool files under poolDir, and gateway.doctor output, citing exact file paths and keys.',
        'Keep status reports concise and actionable across both desktop (Command Center) and mobile (Companion).',
      ],
    }),
    ...(input.monitoringPaths ? [section('Monitoring and log paths', input.monitoringPaths)] : []),
    ...(input.projectsTopology
      ? [section('Farm and project monitoring map', input.projectsTopology)]
      : []),
    section(
      'Current Command Center screen evidence',
      input.screenEvidence ?? 'No screen evidence.',
    ),
    section('Observer evidence', input.observerEvidence),
    section('Saved Co-Pilot memory', input.savedMemory || 'No saved memory.'),
    section('Operator snapshot', input.operator),
    section('Full agent-role inventory', roleInventory),
    section('Fleet and host workload pressure', input.workload),
    section('Pending decisions', input.operator.pendingDecisions),
    section('Backlog and dispatch queue', input.backlog),
    section('Roadmap', input.roadmap),
    section('PR and review state', prReviewState),
    section('Recipe executions', recipeActivity),
    section('Prepare and dev-server activity', {
      prepare: prepareActivity,
      devServerTotals: input.workload.hosts.map((host) => ({
        host: host.host,
        devServer: host.devServer,
      })),
    }),
    section('Watch cadence', input.cadence),
  ].join('\n\n');
}

export async function buildLiveCopilotBootstrapBrief(input: {
  runtime: CopilotBootstrapInput['runtime'];
  checkout: CopilotCheckoutIdentity;
  workload: CopilotWorkloadSnapshot;
  transcriptId?: string;
}): Promise<string> {
  const [operator, savedMemory, roadmap, projects] = await Promise.all([
    operatorSnapshot(),
    loadMemory(),
    readFile(path.join(input.checkout.path, 'docs/ROADMAP-next.md'), 'utf8').catch(() => ''),
    loadProjectConfigs().catch(() => []),
  ]);
  const fleet = getCachedFleet();
  const farmPaths = currentFarmPaths('gateway');
  const devServers = (fleet?.slots ?? []).flatMap((slot) =>
    [...(getActiveResources(slot.slot)?.entries() ?? [])]
      .filter(([resourceId]) => /dev-server|vite|metro/i.test(resourceId))
      .map(([resourceId, pointer]) => ({ slotId: slot.slot, resourceId, ...pointer })),
  );
  const projectsTopology: CopilotProjectTopology[] = projects.map((project) => {
    const packRoot = observedProjectPackRoot(project.name);
    const repoIdentity = sanitizeRepoIdentity(project.repoUrl);
    const slots = (fleet?.slots ?? [])
      .filter((slot) => slot.project === project.name)
      .map((slot) => ({
        slot: slot.slot,
        machine: slot.machine,
        ...(slot.repo ? { repo: slot.repo } : {}),
        branch: slot.branch,
        health: slot.health,
      }));
    return {
      name: project.name,
      ...(repoIdentity ? { repoIdentity } : {}),
      defaultBranch: project.defaultBranch,
      ...(project.ci?.repo ? { ciRepo: project.ci.repo } : {}),
      ...(packRoot ? { packRoot, configPath: path.join(packRoot, 'project.json') } : {}),
      ...(project.worktreeBase ? { worktreeBase: project.worktreeBase } : {}),
      runtimeDir: project.paths.runtimeDir,
      artifactDir: project.paths.artifactDir,
      slots,
      healthChecks: Object.keys(project.health ?? {}),
      defaults: project.defaults,
    };
  });
  const monitoringPaths: CopilotMonitoringPaths = {
    home: farmPaths.home,
    logsDir: farmPaths.state.logs,
    extraLogDirs: farmPaths.state.extraLogDirs,
    runArchiveDir: farmPaths.data.runArchive,
    copilotRuntimeDir: farmPaths.state.copilotRuntime,
    projectsDir: farmPaths.projects,
    poolDir: farmPaths.pool,
  };
  return buildCopilotBootstrapBrief({
    generatedAt: new Date().toISOString(),
    runtime: input.runtime,
    checkout: input.checkout,
    operator,
    screenEvidence: readLastScreenEvidence(input.transcriptId ?? GLOBAL_CHAT_SESSION_ID),
    observerEvidence: readObserverEvidence({ limit: 40 }),
    savedMemory,
    runs: getAllRuns(),
    workload: input.workload,
    backlog: { queue: listItems() },
    roadmap: roadmap.slice(0, 40_000),
    cadence: {
      resourcePoll: 'gateway configured interval',
      conversations: 'native journal subscription; no transcript polling',
      operatorRefresh: 'client controlled',
      activeDevServers: devServers,
    },
    projectsTopology,
    monitoringPaths,
  });
}
