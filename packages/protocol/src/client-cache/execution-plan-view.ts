import type { BacklogItem } from '../contracts/backlog.js';
import type { QueueItem, QueueRestoreTrigger } from '../contracts/dispatch.js';
import {
  monitoredPRKey,
  type PlanMonitoredPRProjection,
  type PRMonitor,
  type PRMonitorRepair,
  type PRMonitorZeroSlotSummary,
  type PRRepairTier,
  type PRRepairWorkspaceSnapshot,
} from '../contracts/pr-monitoring.js';
import type { SlotStatus } from '../contracts/slots.js';
import type { WorkGraphProjection, WorkNode } from '../contracts/work-graph.js';
import type { RunListRow } from '../runs/list-row.js';
import { DEFAULT_EXECUTION_PLAN_TAB, type PlanViewTab } from '../surfaces/view-links-schema.js';

import type { ParkedRunCategory } from './execution-plan.js';

export type { PlanMonitoredPRProjection, PRMonitorZeroSlotSummary };

export function formatRepairTierLabel(tier: PRRepairTier | null | undefined): string {
  if (tier === 'tier-a') return 'Tier A (zero-install)';
  if (tier === 'tier-b') return 'Tier B (shared-cache)';
  return tier === 'tier-c' ? 'Tier C (full slot)' : '';
}

export function repairTierShortCode(tier: PRRepairTier | null | undefined): 'A' | 'B' | 'C' | null {
  return tier === 'tier-a' ? 'A' : tier === 'tier-b' ? 'B' : tier === 'tier-c' ? 'C' : null;
}

export function resolveRepairTier(repair: PRMonitorRepair): PRRepairTier {
  if (repair.tier) return repair.tier;
  return repair.execution.workspacePolicy !== undefined
    ? (repair.execution.repairTier ?? 'tier-a')
    : 'tier-c';
}

export function formatRepairWorkspaceFootprint(ws?: PRRepairWorkspaceSnapshot): string {
  if (!ws || ws.state === 'pruned' || ws.diskBytes <= 0) return '0 MB idle';
  const mb = 1024 * 1024;
  const size =
    ws.diskBytes >= mb
      ? `${(ws.diskBytes / mb).toFixed(1)} MB`
      : `${Math.max(1, Math.round(ws.diskBytes / 1024))} KB`;
  const tier = repairTierShortCode(ws.tier) ?? 'A';
  return `${size} (Tier ${tier}${ws.state === 'idle' ? ', idle' : ''})`;
}

export function prMonitorZeroSlotSummary(monitor: PRMonitor): PRMonitorZeroSlotSummary {
  const hasHeavySlotRun = (monitor.activeRuns ?? []).some((run) => Boolean(run.slotId));
  const openIncidentCount = monitor.incidents.filter((i) => !i.resolvedAt).length;
  const activeRepair = monitor.repairs?.find(
    (r) => r.state !== 'finished' && r.state !== 'cancelled',
  );
  const ws = monitor.repairWorkspace;
  const hasMaterializedWorkspace = Boolean(ws && ws.state !== 'pruned');
  const activeTier = activeRepair
    ? resolveRepairTier(activeRepair)
    : hasMaterializedWorkspace && ws
      ? ws.tier
      : null;
  const isZeroSlot = monitor.lifecycle === 'active' && !hasHeavySlotRun;
  const hasActiveRepair = Boolean(ws?.state === 'active' || activeRepair?.state === 'running');
  return {
    isZeroSlot,
    isLongTermMonitored: Boolean(monitor.longTermMonitoring) || isZeroSlot,
    openIncidentCount,
    activeTier,
    ...(activeRepair ? { activeRepair } : {}),
    ...(activeRepair?.runId ? { activeRepairRunId: activeRepair.runId } : {}),
    workspaceFootprintLabel: formatRepairWorkspaceFootprint(ws),
    workspaceBytes: hasMaterializedWorkspace ? (ws?.diskBytes ?? 0) : 0,
    hasMaterializedWorkspace,
    hasActiveRepair,
    canEscalate:
      isZeroSlot && (openIncidentCount > 0 || activeTier === 'tier-a' || activeTier === 'tier-b'),
    canPrune:
      hasMaterializedWorkspace &&
      ws?.state !== 'pruning' &&
      !hasActiveRepair &&
      !activeRepair?.runId,
  };
}

export function buildMonitoredPRRouteHash(monitor: Pick<PRMonitor, 'config'>): string {
  const { host, repo, number } = monitor.config.pr;
  const params = new URLSearchParams({
    prScope: 'monitored',
    repo,
    pr: String(number),
    prPane: 'monitoring',
  });
  if (host.toLowerCase() !== 'github.com') params.set('prHost', host);
  return `#prs?${params.toString()}`;
}

export function projectMonitoredPRForPlan(monitor: PRMonitor): PlanMonitoredPRProjection {
  const summary = prMonitorZeroSlotSummary(monitor);
  const { activeRepairRunId: runId, activeRepair, activeTier, openIncidentCount } = summary;
  const { host, repo, number: prNumber } = monitor.config.pr;
  return {
    monitorId: monitor.id,
    prKey: monitoredPRKey(monitor.config.pr),
    repo,
    prNumber,
    host,
    ...(monitor.config.project ? { project: monitor.config.project } : {}),
    title: monitor.observation?.title ?? `${repo}#${prNumber}`,
    lifecycle: monitor.lifecycle,
    isZeroSlot: summary.isZeroSlot,
    openIncidentCount,
    activeTier,
    activeTierShortLabel: repairTierShortCode(activeTier),
    ...(activeRepair ? { activeRepairState: activeRepair.state } : {}),
    ...(runId
      ? { activeRepairRunId: runId, repairRunRouteHash: `#runs?run=${encodeURIComponent(runId)}` }
      : {}),
    workspaceFootprintLabel: summary.workspaceFootprintLabel,
    prsRouteHash: buildMonitoredPRRouteHash(monitor),
  };
}

export function matchMonitorForWorkNode(
  node: WorkNode,
  monitors: readonly PRMonitor[],
  run?: RunListRow,
): PRMonitor | undefined {
  if (!monitors.length) return undefined;
  const runIds = new Set(
    [node.latestRunId, node.currentRootRunId, run?.id].filter((v): v is string => Boolean(v)),
  );
  return monitors.find((monitor) => {
    if (monitor.lifecycle === 'stopped') return false;
    const srcRun = monitor.longTermMonitoring?.sourceRunId;
    if (monitor.originatingRunIds.some((id) => runIds.has(id)) || (srcRun && runIds.has(srcRun)))
      return true;
    const { repo, number } = monitor.config.pr;
    if (node.kind === 'reference' && node.reference?.kind === 'github-pr') {
      const ref = node.reference.ref.trim().toLowerCase();
      const repoLow = repo.toLowerCase();
      if (ref === `${repoLow}#${number}` || ref === `#${number}`) return true;
      if (node.reference.url?.toLowerCase().includes(`/${repoLow}/pull/${number}`)) return true;
    }
    return Boolean(
      run?.prNumber === number &&
      (!monitor.config.project || monitor.config.project === run.project),
    );
  });
}

export function collectMonitoredPRsForPlan(params: {
  monitors: readonly PRMonitor[];
  graphs: readonly WorkGraphProjection[];
  selectedProjects?: readonly string[];
}): PlanMonitoredPRProjection[] {
  const projectSet = params.selectedProjects?.length ? new Set(params.selectedProjects) : null;
  const hasGraphs = params.graphs.length > 0;
  return params.monitors
    .filter((m) => m.lifecycle === 'active' || m.lifecycle === 'paused')
    .filter(
      (m) => !projectSet || (m.config.project ? projectSet.has(m.config.project) : !hasGraphs),
    )
    .map(projectMonitoredPRForPlan)
    .sort(
      (a, b) =>
        b.openIncidentCount - a.openIncidentCount ||
        Number(Boolean(b.activeTier)) - Number(Boolean(a.activeTier)) ||
        a.prKey.localeCompare(b.prKey),
    );
}

export type ExecutionPlanTab = PlanViewTab;

export { DEFAULT_EXECUTION_PLAN_TAB };

export interface ExecutionPlanTabOption {
  id: ExecutionPlanTab;
  label: string;
}

export const EXECUTION_PLAN_TABS: readonly ExecutionPlanTabOption[] = [
  { id: 'graph', label: 'Graph' },
  { id: 'queue', label: 'Queue' },
  { id: 'ideas', label: 'Ideas' },
];

export function isExecutionPlanTab(value: string | null | undefined): value is ExecutionPlanTab {
  return value === 'queue' || value === 'graph' || value === 'ideas';
}

export function parseAfkModePreference(raw: string | null | undefined): boolean {
  return raw === '1' || raw === 'true';
}

export function serializeAfkModePreference(enabled: boolean): string {
  return enabled ? '1' : '0';
}

export interface FilteredPlanMultiplexerInputs {
  slots: SlotStatus[];
  runs: RunListRow[];
  queueItems: QueueItem[];
}

/**
 * Filter slots, runs, and queue items by selected projects and machines so
 * Command Center and Companion compute identical slot-multiplexer scopes.
 */
export function filterPlanMultiplexerInputs(params: {
  slots: readonly SlotStatus[];
  runs: readonly RunListRow[];
  queueItems: readonly QueueItem[];
  projects: readonly string[];
  machines: readonly string[];
}): FilteredPlanMultiplexerInputs {
  const projectSet = params.projects.length > 0 ? new Set(params.projects) : null;
  const machineSet = params.machines.length > 0 ? new Set(params.machines) : null;

  const slotMachineById = new Map<string, string>();
  for (const slot of params.slots) {
    slotMachineById.set(slot.slot, slot.machine);
  }

  const slots = params.slots.filter((slot) => {
    if (projectSet && !projectSet.has(slot.project)) return false;
    if (machineSet && !machineSet.has(slot.machine)) return false;
    return true;
  });

  const runs = params.runs.filter((run) => {
    if (projectSet && !projectSet.has(run.project)) return false;
    if (machineSet) {
      const machine =
        run.park?.machine ??
        run.reviewWorkspace?.machine ??
        (run.slotId ? slotMachineById.get(run.slotId) : undefined);
      if (machine && !machineSet.has(machine)) return false;
    }
    return true;
  });

  const queueItems = params.queueItems.filter((item) => {
    if (projectSet && !projectSet.has(item.project)) return false;
    if (machineSet) {
      const machine =
        item.restoreMachineId ??
        item.reviewWorkspaceTarget?.machine ??
        (item.slotId ? slotMachineById.get(item.slotId) : undefined);
      if (machine && !machineSet.has(machine)) return false;
    }
    return true;
  });

  return { slots, runs, queueItems };
}

export function formatPlanSpendUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '$0.00';
  return `$${amount.toFixed(2)}`;
}

export function formatQueueRestoreTriggerLabel(
  trigger: QueueRestoreTrigger | null | undefined,
): string {
  switch (trigger) {
    case 'ci-failed':
      return 'CI failed';
    case 'decision-resolved':
      return 'Decision resolved';
    case 'review-feedback':
      return 'Review feedback';
    case 'upstream-unblocked':
      return 'Upstream unblocked';
    case 'restack':
      return 'Stack restack';
    case 'retarget-base':
      return 'Retarget base';
    case 'manual':
      return 'Manual';
    default:
      return 'Restore';
  }
}

export function formatParkedRunCategoryLabel(category: ParkedRunCategory): string {
  switch (category) {
    case 'detachedCiWatch':
      return 'Detached CI';
    case 'needsDecision':
      return 'Needs Decision';
    case 'paused':
      return 'Paused';
  }
}

export type MultiGraphNodeStatusTone = 'ok' | 'warn' | 'fail' | 'muted';

export interface MultiGraphNodePill {
  id: string;
  title: string;
  status: string;
  tone: MultiGraphNodeStatusTone;
  kind: WorkNode['kind'];
  monitoredPr?: PlanMonitoredPRProjection;
}

export type MultiGraphOverviewGroupKind = 'active' | 'planning' | 'settled';

export interface MultiGraphOverviewCard {
  graph: WorkGraphProjection;
  group: MultiGraphOverviewGroupKind;
  totalNodes: number;
  edgeCount: number;
  doneNodes: number;
  activeNodes: number;
  blockedNodes: number;
  attentionNodes: number;
  progressPercent: number;
  nodePills: MultiGraphNodePill[];
  hiddenNodeCount: number;
}

export interface MultiGraphOverviewGroup {
  kind: MultiGraphOverviewGroupKind;
  label: string;
  cards: MultiGraphOverviewCard[];
}

export interface MultiGraphOverviewModel {
  totalCount: number;
  activeCount: number;
  planningCount: number;
  settledCount: number;
  groups: MultiGraphOverviewGroup[];
  cards: MultiGraphOverviewCard[];
}

export function isLiveWorkGraphStatus(status: string): boolean {
  return (
    status === 'active' ||
    status === 'running' ||
    status === 'waiting' ||
    status === 'needs-attention'
  );
}

/** Resolve the effective local work-graph project inside the active global project scope. */
export function resolveEffectiveWorkGraphProject(
  globalProjects: readonly string[],
  localProject?: string | null,
): string | null {
  const trimmed = localProject?.trim() ?? '';
  if (!trimmed) return null;
  if (globalProjects.length > 0 && !globalProjects.includes(trimmed)) return null;
  return trimmed;
}

/** Shared project-scope filter used by Plan header counts, Command Center canvas, and Companion. */
export function filterWorkGraphsByProjectScope(
  graphs: readonly WorkGraphProjection[],
  globalProjects: readonly string[],
  localProject?: string | null,
): WorkGraphProjection[] {
  const effectiveLocal = resolveEffectiveWorkGraphProject(globalProjects, localProject);
  return graphs.filter((entry) => {
    if (globalProjects.length > 0 && !globalProjects.includes(entry.graph.project)) return false;
    if (effectiveLocal && entry.graph.project !== effectiveLocal) return false;
    return true;
  });
}

function groupForStatus(status: string): MultiGraphOverviewGroupKind {
  if (isLiveWorkGraphStatus(status)) return 'active';
  return status === 'planning' || status === 'paused' ? 'planning' : 'settled';
}

function pillTone(status: string): MultiGraphNodeStatusTone {
  if (status === 'succeeded' || status === 'done' || status === 'ready') return 'ok';
  if (status === 'failed' || status === 'needs-attention') return 'fail';
  if (
    status === 'running' ||
    status === 'queued' ||
    status === 'waiting' ||
    status === 'gated' ||
    status === 'dispatching'
  ) {
    return 'warn';
  }
  return 'muted';
}

export function buildMultiGraphOverview(params: {
  graphs: readonly WorkGraphProjection[];
  backlogItems?: readonly BacklogItem[];
  monitors?: readonly PRMonitor[];
  runs?: readonly RunListRow[];
  maxNodePills?: number;
}): MultiGraphOverviewModel {
  const maxPills = Math.max(1, params.maxNodePills ?? 6);
  const byId = new Map((params.backlogItems ?? []).map((item) => [item.id, item]));
  const runs = params.runs ?? [];
  const monitors = params.monitors ?? [];
  const rank: Record<MultiGraphOverviewGroupKind, number> = { active: 0, planning: 1, settled: 2 };
  const cards: MultiGraphOverviewCard[] = params.graphs
    .map((projection) => {
      let doneNodes = 0;
      let activeNodes = 0;
      let blockedNodes = 0;
      let attentionNodes = 0;
      for (const n of projection.nodes) {
        if (n.status === 'succeeded' || n.status === 'skipped') doneNodes += 1;
        else if (n.status === 'running' || n.status === 'ready' || n.status === 'queued')
          activeNodes += 1;
        else if (n.status === 'waiting' || n.status === 'gated') blockedNodes += 1;
        else if (n.status === 'failed' || n.status === 'needs-attention') attentionNodes += 1;
      }
      const totalNodes = projection.nodes.length;
      const ordered = [...projection.nodes].sort(
        (a, b) => (a.laneOrder ?? 1e9) - (b.laneOrder ?? 1e9),
      );
      const nodePills: MultiGraphNodePill[] = ordered.slice(0, maxPills).map((n) => {
        const linkedRun = runs.find(
          (run) =>
            run.id === n.latestRunId ||
            run.id === n.currentRootRunId ||
            (run.workGraphId === n.graphId && run.workNodeId === n.id),
        );
        const monitor = monitors.length
          ? matchMonitorForWorkNode(n, monitors, linkedRun)
          : undefined;
        const monitoredPr = monitor ? projectMonitoredPRForPlan(monitor) : undefined;
        const showZeroSlotPill = Boolean(
          monitoredPr && monitoredPr.isZeroSlot && monitoredPr.lifecycle === 'active',
        );
        return {
          id: n.id,
          title:
            n.kind === 'reference'
              ? n.reference?.title?.trim() || n.reference?.ref?.trim() || n.id
              : n.backlogItemId
                ? byId.get(n.backlogItemId)?.title || n.backlogItemId
                : n.id,
          status:
            showZeroSlotPill && monitoredPr
              ? monitoredPr.activeTierShortLabel
                ? `0-slot Tier ${monitoredPr.activeTierShortLabel}`
                : monitoredPr.openIncidentCount > 0
                  ? `0-slot (${monitoredPr.openIncidentCount} issue${monitoredPr.openIncidentCount === 1 ? '' : 's'})`
                  : '0-slot PR'
              : n.status,
          tone:
            showZeroSlotPill && monitoredPr
              ? monitoredPr.openIncidentCount > 0
                ? 'warn'
                : 'ok'
              : pillTone(n.status),
          kind: n.kind,
          ...(monitoredPr ? { monitoredPr } : {}),
        };
      });
      return {
        graph: projection,
        group: groupForStatus(projection.graph.status),
        totalNodes,
        edgeCount: projection.edges.length,
        doneNodes,
        activeNodes,
        blockedNodes,
        attentionNodes,
        progressPercent: totalNodes ? Math.round((doneNodes / totalNodes) * 100) : 0,
        nodePills,
        hiddenNodeCount: Math.max(0, totalNodes - nodePills.length),
      };
    })
    .sort(
      (a, b) =>
        rank[a.group] - rank[b.group] ||
        b.graph.graph.updatedAt.localeCompare(a.graph.graph.updatedAt) ||
        a.graph.graph.id.localeCompare(b.graph.graph.id),
    );
  const buckets: [MultiGraphOverviewGroupKind, string][] = [
    ['active', 'Active & Live Plans'],
    ['planning', 'Planning & Paused'],
    ['settled', 'Settled Plans'],
  ];
  const groups = buckets
    .map(([kind, label]) => ({ kind, label, cards: cards.filter((c) => c.group === kind) }))
    .filter((g) => g.cards.length > 0);
  return {
    totalCount: cards.length,
    activeCount: cards.filter((c) => c.group === 'active').length,
    planningCount: cards.filter((c) => c.group === 'planning').length,
    settledCount: cards.filter((c) => c.group === 'settled').length,
    groups,
    cards,
  };
}
