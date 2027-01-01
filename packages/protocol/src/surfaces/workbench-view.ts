// ADR-080 Part A: Pure tree/grouping and inspector-tab model for the `#sessions` workbench, shared
// by Command Center and Companion.
import {
  SESSION_GROUP_LABELS,
  type SessionGroupMode,
} from '../client-cache/session-control-plane-view.js';
import type {
  WorkbenchFacet,
  WorkbenchInspectorPane,
  WorkbenchKindFilter,
  WorkbenchLeaseSummary,
  WorkbenchRecord,
  WorkbenchRowArchetype,
  WorkbenchRowKey,
} from '../contracts/workbench.js';
import {
  type NativeSessionRepoResolution,
  resolveNativeSessionRepos,
} from '../rpc/native-session-links.js';

export interface WorkbenchFilterChoice {
  facet: WorkbenchFacet;
  kind: WorkbenchKindFilter;
}

/** `kind=run` without a facet is the run inventory's address, so All drops it. */
export function chooseWorkbenchFacet(
  facet: WorkbenchFacet,
  kind: WorkbenchKindFilter,
): WorkbenchFilterChoice {
  return { facet, kind: facet === 'all' && kind === 'run' ? 'all' : kind };
}

/** Whether a facet's listed count holds once chosen: not when choosing it drops the kind filter. */
export function workbenchFacetCountHolds(
  facet: WorkbenchFacet,
  kind: WorkbenchKindFilter,
): boolean {
  return chooseWorkbenchFacet(facet, kind).kind === kind;
}

/** For the same reason, choosing the run kind under All selects the equal Runs facet. */
export function chooseWorkbenchKind(
  facet: WorkbenchFacet,
  kind: WorkbenchKindFilter,
): WorkbenchFilterChoice {
  return facet === 'all' && kind === 'run' ? { facet: 'runs', kind: 'all' } : { facet, kind };
}

export interface WorkbenchTreeNode {
  record: WorkbenchRecord;
  depth: number;
  children: WorkbenchTreeNode[];
}

export interface WorkbenchGroup {
  key: string;
  label: string;
  nodes: WorkbenchTreeNode[];
  count: number;
  attentionCount: number;
}

export const WORKBENCH_ARCHETYPE_LABELS: Readonly<Record<WorkbenchRowArchetype, string>> = {
  'native-chat': 'Chat',
  run: 'Run',
  terminal: 'Tmux',
  lead: 'Lead',
  copilot: 'Co-Pilot',
};

export const WORKBENCH_FACET_LABELS = {
  all: 'All',
  'needs-you': 'Needs you',
  runs: 'Runs',
  chats: 'Chats',
  tmux: 'Tmux',
  'holding-device': 'Holding device',
} as const;

export const WORKBENCH_PANE_LABELS: Readonly<Record<WorkbenchInspectorPane, string>> = {
  chat: 'Chat',
  terminal: 'Terminal',
  pipeline: 'Pipeline',
  checklist: 'Checklist',
  'ac-ledger': 'AC Ledger',
  children: 'Children',
  plan: 'Plan',
  resources: 'Resources',
  device: 'Device',
  'diff-prs': 'Diff & PRs',
};

/** A shared device's claim id is its physical id (`sharedDevicePhysicalId`). */
export function deviceLeaseOf(record: WorkbenchRecord): WorkbenchLeaseSummary | undefined {
  return record.leases.find((lease) => lease.claimId.startsWith('device:'));
}

export function availableInspectorPanes(record: WorkbenchRecord): WorkbenchInspectorPane[] {
  if (record.foreignRedacted) {
    return record.leases.length > 0 ? ['resources'] : [];
  }
  const panes: WorkbenchInspectorPane[] = [];
  if (record.current) {
    panes.push(record.current.transport === 'tmux' ? 'terminal' : 'chat');
  }
  if (record.layers.run) panes.push('pipeline');
  if (record.layers.task) {
    panes.push('checklist', 'ac-ledger');
  }
  if (record.roles.lead) {
    panes.push('children', 'plan');
  }
  if (record.leases.length > 0) panes.push('resources');
  if (deviceLeaseOf(record)) panes.push('device');
  panes.push('diff-prs');
  return panes;
}

export function resolveActiveInspectorPane(
  record: WorkbenchRecord,
  requested: WorkbenchInspectorPane | '',
): WorkbenchInspectorPane | '' {
  const panes = availableInspectorPanes(record);
  if (panes.length === 0) return '';
  if (requested && panes.includes(requested)) return requested;
  return panes[0];
}

function buildHierarchyNodes(records: readonly WorkbenchRecord[]): WorkbenchTreeNode[] {
  const byKey = new Map<WorkbenchRowKey, WorkbenchRecord>();
  for (const record of records) byKey.set(record.key, record);

  const childrenByParent = new Map<WorkbenchRowKey, WorkbenchRecord[]>();
  const roots: WorkbenchRecord[] = [];
  for (const record of records) {
    const parentKey = record.parentKey;
    if (parentKey && parentKey !== record.key && byKey.has(parentKey)) {
      const list = childrenByParent.get(parentKey) ?? [];
      list.push(record);
      childrenByParent.set(parentKey, list);
    } else {
      roots.push(record);
    }
  }

  const visited = new Set<WorkbenchRowKey>();
  const toNode = (record: WorkbenchRecord, depth: number): WorkbenchTreeNode => {
    visited.add(record.key);
    const children: WorkbenchTreeNode[] = [];
    for (const child of childrenByParent.get(record.key) ?? []) {
      if (visited.has(child.key)) continue;
      children.push(toNode(child, Math.min(depth + 1, 4)));
    }
    return { record, depth, children };
  };

  const tree = roots.map((root) => toNode(root, 0));
  for (const record of records) {
    if (!visited.has(record.key)) tree.push(toNode(record, 0));
  }
  return tree;
}

export function flattenWorkbenchTree(nodes: readonly WorkbenchTreeNode[]): WorkbenchTreeNode[] {
  return nodes.flatMap((node) => [node, ...flattenWorkbenchTree(node.children)]);
}

/** Primary repo (`explicit/cwd/sole PR -> project`) and secondary PR repos for a workbench row. */
export function resolveWorkbenchRecordRepos(record: WorkbenchRecord): NativeSessionRepoResolution {
  if (record.foreignRedacted) return { secondaryRepos: [] };
  const explicitOrProjected = record.workspace?.repo?.trim() || undefined;
  const project = record.workspace?.project?.trim() || undefined;
  const projectedSecondary = record.workspace?.secondaryRepos;
  const projectedSecondaryCount = record.workspace?.secondaryRepoCount;
  if (explicitOrProjected || projectedSecondary?.length) {
    const primaryRepo = explicitOrProjected ?? project;
    const secondaryRepos = projectedSecondary?.length
      ? projectedSecondary
      : resolveNativeSessionRepos({ repo: primaryRepo, project, prs: record.links.prs })
          .secondaryRepos;
    const secondaryRepoCount =
      projectedSecondaryCount && projectedSecondaryCount > secondaryRepos.length
        ? projectedSecondaryCount
        : undefined;
    return {
      ...(primaryRepo ? { primaryRepo } : {}),
      secondaryRepos,
      ...(secondaryRepoCount ? { secondaryRepoCount } : {}),
    };
  }
  if (record.links.prCount > record.links.prs.length) {
    // Truncated preview without gateway-projected `secondaryRepos`: only report secondary repos if
    // multiple distinct repos are already visible in the preview (a single preview PR repo on a
    // project-only run may just be the repo of that project).
    const resolved = resolveNativeSessionRepos({ prs: record.links.prs });
    return {
      ...(project ? { primaryRepo: project } : {}),
      secondaryRepos: resolved.primaryRepo ? [] : resolved.secondaryRepos,
    };
  }
  return resolveNativeSessionRepos({ project, prs: record.links.prs });
}

function groupBucketFor(
  record: WorkbenchRecord,
  mode: SessionGroupMode,
): { key: string; label: string } {
  if (mode === 'project') {
    const label = resolveWorkbenchRecordRepos(record).primaryRepo || 'Unassigned';
    return { key: `repo:${label.toLowerCase()}`, label };
  }
  if (mode === 'work') {
    const pr = record.links.prs[0];
    if (pr) {
      const label = `${pr.repo}#${pr.number}`;
      return { key: `pr:${label.toLowerCase()}`, label };
    }
    if (record.workspace?.branch) {
      return {
        key: `branch:${record.workspace.branch.toLowerCase()}`,
        label: record.workspace.branch,
      };
    }
    return { key: 'work:unlinked', label: 'Unlinked' };
  }
  return { key: mode, label: SESSION_GROUP_LABELS[mode] };
}

export function buildWorkbenchGroups(
  records: readonly WorkbenchRecord[],
  mode: SessionGroupMode,
): WorkbenchGroup[] {
  const uniqueRecords: WorkbenchRecord[] = [];
  const seenKeys = new Set<WorkbenchRowKey>();
  for (const record of records) {
    if (seenKeys.has(record.key)) continue;
    seenKeys.add(record.key);
    uniqueRecords.push(record);
  }
  if (mode === 'hierarchy' || mode === 'flat') {
    const nodes =
      mode === 'hierarchy'
        ? buildHierarchyNodes(uniqueRecords)
        : uniqueRecords.map((record) => ({ record, depth: 0, children: [] }));
    const attentionCount = uniqueRecords.filter(
      (r) => Boolean(r.attention.direct) || r.attention.descendantCount > 0,
    ).length;
    return [
      {
        key: mode,
        label: SESSION_GROUP_LABELS[mode],
        nodes,
        count: uniqueRecords.length,
        attentionCount,
      },
    ];
  }

  const buckets = new Map<string, { label: string; rows: WorkbenchRecord[] }>();
  for (const record of uniqueRecords) {
    const bucket = groupBucketFor(record, mode);
    const existing = buckets.get(bucket.key);
    if (existing) existing.rows.push(record);
    else buckets.set(bucket.key, { label: bucket.label, rows: [record] });
  }

  return [...buckets.entries()]
    .sort(([, a], [, b]) => a.label.localeCompare(b.label))
    .map(([key, bucket]) => ({
      key,
      label: bucket.label,
      nodes: buildHierarchyNodes(bucket.rows),
      count: bucket.rows.length,
      attentionCount: bucket.rows.filter(
        (r) => Boolean(r.attention.direct) || r.attention.descendantCount > 0,
      ).length,
    }));
}
