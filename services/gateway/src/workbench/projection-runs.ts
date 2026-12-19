// ADR-080 Part A: Run-entity projection helpers for the unified `#sessions` workbench.
import {
  decisionNeedsOperator,
  isTerminalRunStatus,
  type Run,
  type RuntimeCapabilityLease,
  taskTitleText,
  WORKBENCH_ROW_LEASE_PREVIEW_MAX,
  WORKBENCH_ROW_PR_PREVIEW_MAX,
  WORKBENCH_TITLE_MAX_CHARS,
  type WorkbenchAttention,
  type WorkbenchExecutionRef,
  type WorkbenchExecutionState,
  type WorkbenchLeaseSummary,
  type WorkbenchPrPreview,
  type WorkbenchRecord,
  type WorkbenchRowKey,
} from '@farmslot/protocol';

import { runTmuxLink } from '../native-control/session-tmux-links.js';
import { indexRuntimeCapabilityClaims } from '../runtime-capabilities/registry/claims-view.js';
import { holdsClaim, scopedWaitOf } from '../runtime-capabilities/registry/lease-predicates.js';
import { latestHandoff, windowById } from '../runtime-capabilities/shared-devices/windows.js';
import type { RuntimeCapabilityStoreSnapshot } from '../runtime-capabilities/store.js';

import {
  isForeignPrincipal,
  type WorkbenchPrincipalScope,
  type WorkbenchProjectedItem,
  type WorkbenchRunIndexes,
  type WorkbenchSearchMetadata,
} from './types.js';

export const EMPTY_WORKBENCH_LINKS = {
  prs: [] as WorkbenchPrPreview[],
  prCount: 0,
  ticketCount: 0,
  runCount: 0,
  dropCount: 0,
};

export function clampWorkbenchText(
  value: string | undefined,
  max = WORKBENCH_TITLE_MAX_CHARS,
): string {
  if (!value) return '';
  const singleLine = value.replace(/[\r\n\t]+/g, ' ').trim();
  return singleLine.length > max ? `${singleLine.slice(0, max - 1)}…` : singleLine;
}

export function redactForeignWorkbenchRecord(record: WorkbenchRecord): WorkbenchRecord {
  return {
    key: record.key,
    ref: record.ref,
    archetype: record.archetype,
    title: 'another principal',
    roles: {},
    executionCount: 0,
    links: { ...EMPTY_WORKBENCH_LINKS, prs: [] },
    tmuxLinkCount: 0,
    attention: { descendantCount: 0 },
    leases: record.leases.map((lease) => ({
      claimId: lease.claimId,
      label: lease.label,
      role: lease.role,
      ...(lease.windowState ? { windowState: lease.windowState } : {}),
      ...(lease.position !== undefined ? { position: lease.position } : {}),
      manual: lease.manual,
      since: lease.since,
    })),
    leasesOverflow: record.leasesOverflow,
    layers: { passive: { failingChecks: 0 } },
    foreignRedacted: true,
    updatedAt: record.updatedAt,
    revision: record.revision,
  };
}

function leaseWindowState(lease: RuntimeCapabilityLease): WorkbenchLeaseSummary['windowState'] {
  if (lease.state === 'queued') return 'queued';
  if (lease.state === 'acquiring') return 'reserved';
  if (lease.state === 'acquired') return 'ready';
  if (lease.state === 'releasing') return 'closing';
  if (lease.state === 'error') return 'quarantined';
  return lease.keepWarmUntil || lease.providerCleanupDeferred ? 'ready' : 'closed';
}

export function indexLeasesByRun(
  leases: readonly RuntimeCapabilityLease[],
): Map<string, WorkbenchLeaseSummary[]> {
  const map = new Map<string, WorkbenchLeaseSummary[]>();
  const { waiterPositionByLeaseId } = indexRuntimeCapabilityClaims(leases);

  for (const lease of leases) {
    const wait = scopedWaitOf(lease);
    const holding = holdsClaim(lease);
    if (!holding && !wait) continue;
    const runId = lease.owner.runId;
    const list = map.get(runId) ?? [];
    if (wait) {
      list.push({
        claimId: wait.claimId,
        label: clampWorkbenchText(wait.claimId, 64),
        role: 'waiter',
        position: waiterPositionByLeaseId.get(lease.id) ?? 1,
        manual: false,
        since: wait.enqueuedAt,
      });
    } else {
      const claims =
        lease.claims && lease.claims.length > 0
          ? lease.claims
          : [{ id: `${lease.slotId}:${lease.capabilityId}` }];
      for (const claim of claims) {
        list.push({
          claimId: claim.id,
          label: clampWorkbenchText(claim.id, 64),
          role: 'holder',
          windowState: leaseWindowState(lease),
          manual: false,
          since: lease.acquiredAt ?? lease.updatedAt,
        });
      }
    }
    map.set(runId, list);
  }
  return map;
}

/** The run whose window left a shared device dirty needs someone to clean it, by run id. */
export function quarantineAttentionByRun(
  snapshot: RuntimeCapabilityStoreSnapshot,
  scope: WorkbenchPrincipalScope,
): Map<string, WorkbenchAttention> {
  const byRun = new Map<string, WorkbenchAttention>();
  for (const physicalId of new Set((snapshot.handoffs ?? []).map((h) => h.physicalId))) {
    const handoff = latestHandoff(snapshot, physicalId);
    if (handoff?.state !== 'quarantined') continue;
    const window = windowById(snapshot, handoff.toWindowId ?? handoff.fromWindowId ?? '');
    if (!window) continue;
    byRun.set(window.owner.runId, {
      reason: 'device-quarantined',
      since: handoff.quarantine?.at ?? handoff.updatedAt,
      ...(scope.callerAuthorized
        ? {
            action: {
              kind: 'quarantine',
              claimId: physicalId,
              handoffId: handoff.id,
              epoch: handoff.epoch,
            },
          }
        : {}),
    });
  }
  return byRun;
}

function runExecutionState(run: Run): WorkbenchExecutionState {
  if (run.status === 'created' || run.status === 'slot-finding' || run.status === 'preparing') {
    return 'starting';
  }
  if (run.status === 'failed') return 'failed';
  if (
    run.status === 'human-gating' ||
    run.status === 'needs-decision' ||
    run.status === 'blocked' ||
    run.status === 'paused' ||
    run.status === 'ci-watching'
  ) {
    return 'idle';
  }
  if (isTerminalRunStatus(run.status)) return 'closed';
  return 'active';
}

function runDirectAttention(
  run: Run,
  scope: WorkbenchPrincipalScope,
  quarantine: WorkbenchAttention | undefined,
): WorkbenchAttention | undefined {
  const pendingDecision = run.decisions.find(decisionNeedsOperator);
  if (pendingDecision) {
    const isGate =
      run.status === 'human-gating' ||
      pendingDecision.type === 'plan_confirmation' ||
      pendingDecision.type === 'review_posting' ||
      pendingDecision.type.startsWith('engine_');
    return {
      reason: isGate ? 'gate' : 'decision',
      since: pendingDecision.createdAt,
      ...(scope.callerAuthorized
        ? {
            action: isGate
              ? { kind: 'run-gate', runId: run.id, gateId: pendingDecision.id }
              : { kind: 'decision', decisionId: pendingDecision.id },
          }
        : {}),
    };
  }
  // The device blocks other runs too, so it comes before this run's own block.
  if (quarantine) return quarantine;
  if (run.status === 'blocked') {
    return { reason: 'blocked', since: run.updatedAt };
  }
  return undefined;
}

function collectRunPrs(
  run: Run,
  prCiByKey: ReadonlyMap<string, WorkbenchPrPreview['ci']>,
): {
  prs: WorkbenchPrPreview[];
  searchPrs: WorkbenchSearchMetadata['prs'];
  failingChecks: number;
} {
  const prs: WorkbenchPrPreview[] = [];
  const searchPrs: WorkbenchSearchMetadata['prs'] = [];
  let failingChecks = 0;
  for (const pub of run.prPublications ?? []) {
    const host = pub.pr.host.toLowerCase();
    const repo = pub.pr.repo;
    const number = pub.pr.number;
    const ci = prCiByKey.get(`${host}/${repo.toLowerCase()}#${number}`);
    if (ci === 'fail') failingChecks += 1;
    searchPrs.push({ host, repo: repo.toLowerCase(), number });
    if (prs.length < WORKBENCH_ROW_PR_PREVIEW_MAX) {
      prs.push({ repo, number, ...(ci ? { ci } : {}) });
    }
  }
  return { prs, searchPrs, failingChecks };
}

function buildRunLayers(
  run: Run,
  failingChecks: number,
  directAttention: WorkbenchAttention | undefined,
): WorkbenchRecord['layers'] {
  const runningStep = run.steps.find((step) => step.status === 'running');
  const completedSteps = run.steps.filter((step) => step.status === 'done').length;
  const totalSteps = run.steps.length;
  return {
    passive: { failingChecks },
    ...(totalSteps > 0
      ? {
          task: {
            completedSteps,
            totalSteps,
            ...(run.status === 'blocked' ? { signal: 'blocked' } : {}),
            observedAt: run.updatedAt,
          },
        }
      : {}),
    run: {
      runId: run.id,
      status: run.status,
      ...(run.familyId ? { familyId: run.familyId } : {}),
      ...(runningStep ? { stage: runningStep.name } : {}),
      ...(directAttention?.reason === 'gate' ? { gate: 'pending' } : {}),
    },
  };
}

function buildRunSearchMeta(
  run: Run,
  foreign: boolean,
  searchPrs: WorkbenchSearchMetadata['prs'],
  allLeases: readonly WorkbenchLeaseSummary[],
): WorkbenchSearchMetadata {
  const stateBucket = isTerminalRunStatus(run.status) ? 'closed' : 'active';
  const claimIds = allLeases.map((lease) => lease.claimId);
  const leaseRoles = allLeases.map((lease) => lease.role);
  if (foreign) {
    return { prs: [], tickets: [], runIds: [], dropIds: [], stateBucket, claimIds, leaseRoles };
  }
  return {
    project: run.project,
    branch: run.branch ?? undefined,
    prs: searchPrs,
    tickets: run.ticketOrPr ? [run.ticketOrPr.toUpperCase()] : [],
    runIds: [run.id],
    dropIds: [],
    stateBucket,
    claimIds,
    leaseRoles,
  };
}

function buildRunCurrent(
  run: Run,
  slots: WorkbenchRunIndexes['slots'],
): WorkbenchExecutionRef | undefined {
  if (isTerminalRunStatus(run.status)) return undefined;
  const executionNodeId =
    (run.slotId ? slots.get(run.slotId)?.machine : undefined) ??
    run.origin?.executionNodeId ??
    'local';
  return {
    transport: run.transport === 'native' ? 'native' : 'tmux',
    executionNodeId,
    ...(run.slotId ? { tmuxSession: run.slotId } : {}),
    state: runExecutionState(run),
  };
}

export function buildRunItem(
  run: Run,
  revision: string,
  { leasesByRunId, prCiByKey, slots, quarantineByRunId }: WorkbenchRunIndexes,
  scope: WorkbenchPrincipalScope,
): WorkbenchProjectedItem {
  const key: WorkbenchRowKey = `run:${run.id}`;
  const allLeases = leasesByRunId.get(run.id) ?? [];
  const leases = allLeases.slice(0, WORKBENCH_ROW_LEASE_PREVIEW_MAX);
  const { prs, searchPrs, failingChecks } = collectRunPrs(run, prCiByKey);
  // Only verified Run.origin parents a run under its origin native chat (never bare workLinks.runIds).
  const parentKey: WorkbenchRowKey | undefined = run.origin
    ? `native:${run.origin.executionNodeId}/${run.origin.sessionId}`
    : undefined;
  const current = buildRunCurrent(run, slots);
  const directAttention = runDirectAttention(run, scope, quarantineByRunId.get(run.id));
  const tmuxLink = runTmuxLink(run, slots);
  const ownerPrincipalId = run.createdByPrincipalId ?? run.nativeOwnerPrincipalId;
  const foreign = isForeignPrincipal(ownerPrincipalId, scope);
  const title = clampWorkbenchText(
    (run.summary ? taskTitleText(run.summary) : '') || run.ticketOrPr || run.id,
  );

  const rawRecord: WorkbenchRecord = {
    key,
    ref: { entity: 'run', runId: run.id },
    archetype: 'run',
    title,
    roles: {},
    ...(current ? { current } : {}),
    executionCount: Math.max(run.agentContexts?.length ?? 0, current ? 1 : 0),
    ...(parentKey ? { parentKey } : {}),
    links: {
      prs,
      prCount: searchPrs.length,
      ticketCount: run.ticketOrPr ? 1 : 0,
      runCount: 0,
      dropCount: 0,
    },
    tmuxLinkCount: tmuxLink ? 1 : 0,
    workspace: {
      ...(run.slotId ? { slotId: run.slotId } : {}),
      project: run.project,
      ...(run.branch ? { branch: clampWorkbenchText(run.branch, 96) } : {}),
    },
    attention: { ...(directAttention ? { direct: directAttention } : {}), descendantCount: 0 },
    leases,
    leasesOverflow: allLeases.length > leases.length,
    layers: buildRunLayers(run, failingChecks, directAttention),
    updatedAt: run.updatedAt,
    revision,
  };

  return {
    tmuxLinks: tmuxLink && !foreign ? [tmuxLink] : [],
    record: foreign ? redactForeignWorkbenchRecord(rawRecord) : rawRecord,
    ...(ownerPrincipalId ? { ownerPrincipalId } : {}),
    searchMeta: buildRunSearchMeta(run, foreign, searchPrs, allLeases),
  };
}
