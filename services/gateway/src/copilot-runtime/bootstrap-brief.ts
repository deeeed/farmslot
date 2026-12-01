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

const MAX_ROLE_INVENTORY = 30;
const MAX_PR_REVIEW_STATE = 25;
const MAX_STEP_ACTIVITY = 20;
const MAX_ERROR_CHARS = 240;
const MAX_ROADMAP_CHARS = 4_000;
const MAX_SECTION_CHARS = 24_000;
const MAX_TOPOLOGY_SECTION_CHARS = 64_000;

const TERMINAL_RUN_STATUSES = new Set(['done', 'failed', 'cancelled', 'aborted', 'archived']);
const TERMINAL_CONTEXT_STATUSES = new Set([
  'done',
  'completed',
  'stopped',
  'closed',
  'failed',
  'cancelled',
]);

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}… [truncated ${text.length - maxChars} chars]`;
}

function runRecencyKey(run: Run): string {
  return run.completedAt ?? run.startedAt ?? run.createdAt ?? '';
}

function compareRunsByPriority(a: Run, b: Run): number {
  const aActive = !TERMINAL_RUN_STATUSES.has(a.status);
  const bActive = !TERMINAL_RUN_STATUSES.has(b.status);
  if (aActive !== bActive) return aActive ? -1 : 1;
  const aFailed = a.status === 'failed';
  const bFailed = b.status === 'failed';
  if (aFailed !== bFailed) return aFailed ? -1 : 1;
  return runRecencyKey(b).localeCompare(runRecencyKey(a));
}

function boundedList<T>(
  all: readonly T[],
  limit: number,
  queryHint: string,
): { total: number; omitted: number; items: T[]; hint?: string } {
  const items = all.slice(0, limit);
  const omitted = Math.max(0, all.length - items.length);
  return {
    total: all.length,
    omitted,
    items,
    ...(omitted > 0 ? { hint: queryHint } : {}),
  };
}

function summarizePublishGate(gate: unknown): unknown {
  if (!gate || typeof gate !== 'object') return undefined;
  const record = gate as Record<string, unknown>;
  const summary: Record<string, unknown> = {};
  for (const key of ['state', 'status', 'decision', 'mode', 'reason', 'summary', 'updatedAt']) {
    const val = record[key];
    if (typeof val === 'string') summary[key] = truncateText(val, MAX_ERROR_CHARS);
    else if (typeof val === 'boolean' || typeof val === 'number') summary[key] = val;
  }
  return Object.keys(summary).length > 0 ? summary : { present: true };
}

function summarizeStep(run: Run, step: Run['steps'][number]) {
  return {
    runId: run.id,
    flowType: run.flowType,
    name: step.name,
    status: step.status,
    ...(step.startedAt ? { startedAt: step.startedAt } : {}),
    ...(step.completedAt ? { completedAt: step.completedAt } : {}),
    ...(typeof step.durationMs === 'number' ? { durationMs: step.durationMs } : {}),
    ...(typeof step.detail === 'string' && step.detail
      ? { detail: truncateText(step.detail, MAX_ERROR_CHARS) }
      : {}),
  };
}

function isActiveStep(status: string | undefined): boolean {
  return status === 'running' || status === 'in_progress' || status === 'waiting';
}

function section(title: string, value: unknown, maxChars = MAX_SECTION_CHARS): string {
  const redacted = redactCopilotValue(value);
  const serialized = typeof redacted === 'string' ? redacted : JSON.stringify(redacted, null, 2);
  const body =
    serialized.length <= maxChars
      ? serialized
      : `${serialized.slice(0, maxChars)}\n... [truncated ${serialized.length - maxChars} chars; query gateway RPC or Monitoring paths for full history]`;
  return `## ${title}\n${body}`;
}

export function buildCopilotBootstrapBrief(input: CopilotBootstrapInput): string {
  const orderedRuns = [...input.runs].sort(compareRunsByPriority);

  const allRoleInventory = orderedRuns.flatMap((run) =>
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
  allRoleInventory.sort((a, b) => {
    const aActive = !TERMINAL_CONTEXT_STATUSES.has(a.status);
    const bActive = !TERMINAL_CONTEXT_STATUSES.has(b.status);
    if (aActive !== bActive) return aActive ? -1 : 1;
    return 0;
  });
  const roleInventory = boundedList(
    allRoleInventory,
    MAX_ROLE_INVENTORY,
    'Use run.list / run.get RPC to inspect older agent contexts.',
  );

  const allPrReviewState = orderedRuns
    .filter((run) => run.prNumber || run.flowType === 'review-pr')
    .map((run) => {
      const publishGate = summarizePublishGate(run.engineState?.publishGate);
      return {
        runId: run.id,
        flowType: run.flowType,
        status: run.status,
        prNumber: run.prNumber,
        prState: run.prState,
        reviewMode: run.reviewMode,
        reviewValidationDepth: run.reviewValidationDepth,
        ...(publishGate !== undefined ? { publishGate } : {}),
      };
    });
  const prReviewState = boundedList(
    allPrReviewState,
    MAX_PR_REVIEW_STATE,
    'Use run.list / pr.list RPC to inspect older PR review runs.',
  );

  const allRecipeActivity = orderedRuns.flatMap((run) =>
    (run.steps ?? [])
      .filter((step) => step.name.toLowerCase().includes('recipe'))
      .map((step) => summarizeStep(run, step)),
  );
  allRecipeActivity.sort((a, b) => {
    const aActive = isActiveStep(a.status);
    const bActive = isActiveStep(b.status);
    if (aActive !== bActive) return aActive ? -1 : 1;
    const aFailed = a.status === 'failed';
    const bFailed = b.status === 'failed';
    if (aFailed !== bFailed) return aFailed ? -1 : 1;
    return 0;
  });
  const recipeActivity = boundedList(
    allRecipeActivity,
    MAX_STEP_ACTIVITY,
    'Use run.get RPC or runArchiveDir to inspect full recipe step outputs.',
  );

  const allPrepareActivity = orderedRuns.flatMap((run) =>
    (run.steps ?? [])
      .filter((step) => step.name.toLowerCase().includes('prepare'))
      .map((step) => summarizeStep(run, step)),
  );
  allPrepareActivity.sort((a, b) => {
    const aActive = isActiveStep(a.status);
    const bActive = isActiveStep(b.status);
    if (aActive !== bActive) return aActive ? -1 : 1;
    const aFailed = a.status === 'failed';
    const bFailed = b.status === 'failed';
    if (aFailed !== bFailed) return aFailed ? -1 : 1;
    return 0;
  });
  const prepareActivity = boundedList(
    allPrepareActivity,
    MAX_STEP_ACTIVITY,
    'Use run.get RPC or gateway logs to inspect full prepare step outputs.',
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
      ? [
          section(
            'Farm and project monitoring map',
            input.projectsTopology,
            MAX_TOPOLOGY_SECTION_CHARS,
          ),
        ]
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
    section('Roadmap', truncateText(input.roadmap, MAX_ROADMAP_CHARS)),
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
    roadmap: roadmap.slice(0, MAX_ROADMAP_CHARS),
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
