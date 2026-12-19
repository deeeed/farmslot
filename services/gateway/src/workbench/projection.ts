// ADR-080 Part A: Pure, bounded O(N) projection over authoritative gateway stores.
// Never opens `.journal` files and enforces A5.5 row size bounds (<= 2 kB p99, <= 4 kB hard cap).
import type { PRMonitor, WorkbenchPrPreview, WorkbenchRowKey } from '@farmslot/protocol';

import type { SessionLinksRecord } from '../native-control/session-links-store.js';
import { autoTmuxLinksByChat } from '../native-control/session-tmux-links.js';

import { buildNativeItem, buildTerminalItem } from './projection-native.js';
import { buildRunItem, indexLeasesByRun, quarantineAttentionByRun } from './projection-runs.js';
import type {
  WorkbenchProjectedItem,
  WorkbenchProjectionInputs,
  WorkbenchProjectionSnapshot,
} from './types.js';

export { redactForeignWorkbenchRecord } from './projection-runs.js';

function derivePrCiStatus(monitor: PRMonitor): WorkbenchPrPreview['ci'] | undefined {
  const checks = monitor.observation?.checks;
  if (!checks || checks.length === 0) return undefined;
  if (checks.some((check) => check.status === 'failed')) return 'fail';
  if (checks.some((check) => check.status === 'pending' || check.status === 'unknown')) {
    return 'pending';
  }
  return 'pass';
}

function buildPrCiIndex(monitors: readonly PRMonitor[]): Map<string, WorkbenchPrPreview['ci']> {
  const index = new Map<string, WorkbenchPrPreview['ci']>();
  for (const monitor of monitors) {
    const pr = monitor.config.pr;
    const key = `${pr.host.toLowerCase()}/${pr.repo.toLowerCase()}#${pr.number}`;
    const ci = derivePrCiStatus(monitor);
    if (ci) index.set(key, ci);
  }
  return index;
}

function computeAncestorRollups(byKey: Map<WorkbenchRowKey, WorkbenchProjectedItem>): void {
  const childrenMap = new Map<WorkbenchRowKey, WorkbenchRowKey[]>();
  for (const item of byKey.values()) {
    if (item.record.foreignRedacted) continue;
    const parent = item.record.parentKey;
    if (!parent || parent === item.record.key) continue;
    const parentItem = byKey.get(parent);
    if (!parentItem || parentItem.record.foreignRedacted) continue;
    const list = childrenMap.get(parent) ?? [];
    list.push(item.record.key);
    childrenMap.set(parent, list);
  }

  const memo = new Map<WorkbenchRowKey, { childCount: number; descendantAttention: number }>();
  const visiting = new Set<WorkbenchRowKey>();

  const rollup = (key: WorkbenchRowKey): { childCount: number; descendantAttention: number } => {
    const cached = memo.get(key);
    if (cached) return cached;
    if (visiting.has(key)) return { childCount: 0, descendantAttention: 0 };
    visiting.add(key);
    let childCount = 0;
    let descendantAttention = 0;
    for (const childKey of childrenMap.get(key) ?? []) {
      const child = byKey.get(childKey);
      if (!child) continue;
      childCount += 1;
      if (child.record.attention.direct) descendantAttention += 1;
      const sub = rollup(childKey);
      childCount += sub.childCount;
      descendantAttention += sub.descendantAttention;
    }
    visiting.delete(key);
    const result = { childCount, descendantAttention };
    memo.set(key, result);
    return result;
  };

  for (const [key, item] of byKey) {
    if (item.record.foreignRedacted) continue;
    const stats = rollup(key);
    if (stats.childCount === 0 && !item.record.roles.lead) continue;
    item.record.attention.descendantCount = stats.descendantAttention;
    if (item.record.ref.entity === 'native') {
      item.record.roles.lead = {
        ...item.record.roles.lead,
        childCount: stats.childCount,
        descendantAttention: stats.descendantAttention,
      };
      if (item.record.archetype === 'native-chat' && stats.childCount > 0) {
        item.record.archetype = 'lead';
      }
    }
  }
}

export function buildWorkbenchProjection(
  inputs: WorkbenchProjectionInputs,
): WorkbenchProjectionSnapshot {
  const prCiByKey = buildPrCiIndex(inputs.prMonitors);
  const leasesByRunId = indexLeasesByRun(inputs.capabilitySnapshot.leases);
  const slots = new Map(inputs.slots.map((slot) => [slot.slot, slot]));
  const runIndexes = {
    leasesByRunId,
    prCiByKey,
    slots,
    quarantineByRunId: quarantineAttentionByRun(inputs.capabilitySnapshot, inputs.scope),
  };
  const autoTmuxLinks = autoTmuxLinksByChat(inputs.runs, slots, inputs.scope);
  const items: WorkbenchProjectedItem[] = [];
  const byKey = new Map<WorkbenchRowKey, WorkbenchProjectedItem>();

  for (const run of inputs.runs) {
    const item = buildRunItem(run, inputs.revision, runIndexes, inputs.scope);
    items.push(item);
    byKey.set(item.record.key, item);
  }

  const linkByKey = new Map<string, SessionLinksRecord>();
  for (const record of inputs.sessionLinks) {
    linkByKey.set(`${record.executionNodeId}/${record.sessionId}`, record);
  }
  const liveByKey = new Map<string, WorkbenchProjectionInputs['liveNativeSessions'][number]>();
  for (const live of inputs.liveNativeSessions) {
    if (live.workerManaged) continue;
    liveByKey.set(`${live.executionNodeId}/${live.id}`, live);
  }

  const copilotTarget = inputs.copilotSession?.nativeSession;
  const copilotKey = copilotTarget
    ? `${copilotTarget.executionNodeId ?? 'local'}/${copilotTarget.sessionId}`
    : undefined;

  const allNativeKeys = new Set<string>([...linkByKey.keys(), ...liveByKey.keys()]);
  if (copilotKey) allNativeKeys.add(copilotKey);

  for (const sessionKey of allNativeKeys) {
    const linkRecord = linkByKey.get(sessionKey);
    const live = liveByKey.get(sessionKey);
    if (!linkRecord && !live) {
      if (sessionKey === copilotKey && copilotTarget && inputs.copilotSession) {
        const nodeId = copilotTarget.executionNodeId ?? 'local';
        const synthetic: SessionLinksRecord = {
          version: 1,
          executionNodeId: nodeId,
          sessionId: copilotTarget.sessionId,
          ownerPrincipalId: inputs.scope.callerPrincipalId ?? 'gateway-copilot',
          workLinks: { prs: [], tickets: [], runIds: [], dropIds: [] },
          dismissedAutoLinks: [],
          autoOverflow: { prs: [], tickets: [], runIds: [], dropIds: [] },
          title: inputs.copilotSession.displayName || 'Co-Pilot',
          state: inputs.copilotSession.status === 'running' ? 'active' : 'closed',
          updatedAt: inputs.copilotSession.lastRolledOverAt ?? new Date().toISOString(),
        };
        const item = buildNativeItem(
          synthetic,
          undefined,
          true,
          inputs.revision,
          prCiByKey,
          inputs.workGraphBySessionKey?.get(sessionKey),
          inputs.scope,
        );
        items.push(item);
        byKey.set(item.record.key, item);
      }
      continue;
    }
    const item = buildNativeItem(
      linkRecord,
      live,
      sessionKey === copilotKey,
      inputs.revision,
      prCiByKey,
      inputs.workGraphBySessionKey?.get(sessionKey),
      inputs.scope,
      autoTmuxLinks.get(sessionKey),
    );
    items.push(item);
    byKey.set(item.record.key, item);
  }

  for (const worker of inputs.tmux.workers) {
    if (worker.linkedRunId) continue;
    const item = buildTerminalItem(worker, inputs.revision);
    if (!byKey.has(item.record.key)) {
      items.push(item);
      byKey.set(item.record.key, item);
    }
  }

  computeAncestorRollups(byKey);

  return { revision: inputs.revision, items, byKey, leasesByRunId, prCiByKey };
}
