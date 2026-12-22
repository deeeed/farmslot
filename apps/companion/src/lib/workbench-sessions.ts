import {
  buildWorkbenchGroups,
  deriveRunLifecycleView,
  formatPrStackBadge,
  formatPrStackTooltip,
  formatSecondaryReposAccessibleLabel,
  formatSecondaryReposBadge,
  isTerminalRunStatus,
  type NativeSessionObservableWork,
  parseWorkbenchSearchQuery,
  resolveWorkbenchRecordRepos,
  type SessionGroupMode,
  type TmuxWorkerWatchEntry,
  type WorkbenchExecutionState,
  type WorkbenchFacet,
  type WorkbenchKindFilter,
  type WorkbenchLeaseSummary,
  type WorkbenchListParams,
  type WorkbenchListResult,
  type WorkbenchRecord,
  type WorkbenchTreeNode,
} from '@farmslot/protocol';

import { type GlobalFilters, normalizeFilters } from '../store/filters';
import type { ResolvedWatchlistItem, WatchlistStatusTone } from '../store/watchlist-model';

import { companionRunStatusLabel } from './run-status-display';
import { type CopilotCardModel, type WorkerPaneFilter } from './sessions-screen';
import { type TmuxWorkerListItem, tmuxWorkerSessionKey } from './tmux-workers';

export interface SessionsView {
  facet: WorkbenchFacet;
  kind: WorkbenchKindFilter;
  query: string;
}

/** What a Sessions view is made of, so each read is observed only where something shows it. */
export interface SessionsScope {
  /** The tmux pane inventory, which alone carries pane refs, instead of the workbench rows. */
  panes: boolean;
  /** The Co-Pilot card and the pinned runs and chats above the rows. */
  pinned: boolean;
  /** Runs, which `run.list` can supply to a principal refused the workbench. */
  runs: boolean;
  /** Pinned tmux panes. */
  paneWatches: boolean;
  /** Closed chats and runs are hidden until asked for. */
  closable: boolean;
}

export function sessionsScope({ facet, kind, query }: SessionsView): SessionsScope {
  const panes =
    !query.trim() &&
    (facet === 'tmux'
      ? kind === 'all' || kind === 'terminal'
      : facet === 'all' && kind === 'terminal');
  return {
    panes,
    pinned: (facet === 'all' || facet === 'chats') && (kind === 'all' || kind === 'native'),
    runs: (facet === 'all' || facet === 'runs') && (kind === 'all' || kind === 'run'),
    paneWatches: panes || (facet === 'all' && kind === 'all'),
    closable: facet === 'all' || facet === 'runs' || facet === 'chats',
  };
}

const PAGE_LIMIT = 100;

/**
 * The `workbench.list` read behind a view, or why its search text is refused. Hidden closed rows
 * are left out at the source so they never fill a page; a typed `state:` wins. Needs you and
 * Holding device are never narrowed: an ended run can still hold a quarantined device.
 */
export function workbenchListRequest(
  view: SessionsView,
  showClosed: boolean,
): { params: WorkbenchListParams } | { error: string } {
  const typed = view.query.trim();
  const parsed = parseWorkbenchSearchQuery(typed);
  if (!parsed.ok) return { error: parsed.error };
  const hideClosed = sessionsScope(view).closable && !showClosed && !parsed.value.state;
  const query = hideClosed ? `${typed} state:active`.trim() : typed;
  return {
    params: {
      ...(view.facet !== 'all' ? { facet: view.facet } : {}),
      ...(view.kind !== 'all' ? { kind: view.kind } : {}),
      ...(query ? { query } : {}),
      limit: PAGE_LIMIT,
    },
  };
}

export type WorkbenchPage = Extract<WorkbenchListResult, { stale: false }>;

/** Pages loaded after the first, valid only for the first page they continue. */
export interface WorkbenchMorePages {
  request: string;
  revision: string;
  rows: readonly WorkbenchRecord[];
  nextCursor?: string;
}

/** The first page and its continuations; pages of another request or revision are ignored. */
export function joinWorkbenchPages(
  request: string,
  first: WorkbenchPage,
  more: WorkbenchMorePages | undefined,
): WorkbenchMorePages {
  if (more && more.request === request && more.revision === first.revision) {
    return { ...more, rows: appendNewRows(first.rows, more.rows) };
  }
  return { request, revision: first.revision, rows: first.rows, nextCursor: first.nextCursor };
}

export function appendWorkbenchPage(
  loaded: WorkbenchMorePages,
  page: WorkbenchPage,
): WorkbenchMorePages {
  return { ...loaded, rows: appendNewRows(loaded.rows, page.rows), nextCursor: page.nextCursor };
}

function appendNewRows(
  rows: readonly WorkbenchRecord[],
  next: readonly WorkbenchRecord[],
): readonly WorkbenchRecord[] {
  const seen = new Set(rows.map((row) => row.key));
  const added = next.filter((row) => !seen.has(row.key));
  return added.length ? [...rows, ...added] : rows;
}

/**
 * The global project and machine filters over loaded rows. A row naming no project or machine
 * stays, and so does another principal's: its redacted content says nothing to filter on.
 */
export function filterWorkbenchRows(
  rows: readonly WorkbenchRecord[],
  filters: GlobalFilters,
  localGatewayMachine?: string,
): readonly WorkbenchRecord[] {
  const { machines, projects } = normalizeFilters(filters);
  if (!machines.length && !projects.length) return rows;
  return rows.filter((row) => {
    if (row.foreignRedacted) return true;
    const project = row.workspace?.project;
    if (projects.length && project && !projects.includes(project)) return false;
    const node = recordNode(row);
    if (!machines.length || !node || machines.includes(node)) return true;
    return Boolean(
      node === 'local' && localGatewayMachine && machines.includes(localGatewayMachine),
    );
  });
}

function recordNode({ current, ref }: WorkbenchRecord): string | undefined {
  return current?.executionNodeId ?? (ref.entity === 'run' ? undefined : ref.executionNodeId);
}

export type SessionOpenTarget =
  | { href: '/(tabs)/copilot' }
  | { href: { pathname: '/run/[id]'; params: { id: string } } }
  | { href: { pathname: '/native'; params: { sessionId: string; executionNodeId: string } } }
  /** A tmux session names no pane: its panes are in the Tmux list. */
  | { paneSessionKey: string };

/** Where a row opens; nothing for another principal's. */
export function sessionOpenTarget(record: WorkbenchRecord): SessionOpenTarget | null {
  const { ref } = record;
  if (record.foreignRedacted) return null;
  if (record.roles.copilot) return { href: '/(tabs)/copilot' };
  if (ref.entity === 'run') return { href: { pathname: '/run/[id]', params: { id: ref.runId } } };
  if (ref.entity === 'terminal')
    return { paneSessionKey: tmuxWorkerSessionKey(ref.executionNodeId, ref.tmuxSession) };
  const { executionNodeId, sessionId } = ref;
  return { href: { pathname: '/native', params: { sessionId, executionNodeId } } };
}

const STATE_TONES: Readonly<Record<WorkbenchExecutionState, WatchlistStatusTone>> = {
  starting: 'warn',
  active: 'running',
  idle: 'ok',
  closed: 'muted',
  failed: 'fail',
  unknown: 'muted',
};

export interface SessionRowBadge {
  label: string;
  accessibilityLabel: string;
}

export interface SessionRowView {
  /** Empty for another principal's row, whose state is not shown. */
  state: string;
  tone: WatchlistStatusTone;
  context: string;
  attention: string;
  secondaryReposBadge?: SessionRowBadge;
  prStackBadge?: SessionRowBadge;
  /** The chat's Observable Work unit; absent for a chat without one. */
  work?: NativeSessionObservableWork;
  chips: string[];
}

export function sessionRowView(
  record: WorkbenchRecord,
  groupMode?: SessionGroupMode,
): SessionRowView {
  const leases = record.leases.map(leaseLabel);
  if (record.foreignRedacted)
    return { state: '', tone: 'muted', context: '', attention: '', chips: leases };
  const { attention, layers, links, roles, workspace } = record;
  const { primaryRepo, secondaryRepos, secondaryRepoCount } = resolveWorkbenchRecordRepos(record);
  const secondaryCount = Math.max(secondaryRepoCount ?? 0, secondaryRepos.length);
  const status = layers.run?.status;
  const state = record.current?.state ?? 'closed';
  const children = roles.lead?.childCount ?? 0;
  const { task } = layers;
  const secondaryReposBadge: SessionRowBadge | undefined = secondaryCount
    ? {
        label: formatSecondaryReposBadge(secondaryCount),
        accessibilityLabel: formatSecondaryReposAccessibleLabel(
          primaryRepo,
          secondaryRepos,
          secondaryCount,
        ),
      }
    : undefined;
  const prStackBadge: SessionRowBadge | undefined =
    groupMode === 'work' && links.prCount > 1
      ? {
          label: formatPrStackBadge(links.prCount),
          accessibilityLabel: formatPrStackTooltip(links.prs, links.prCount),
        }
      : undefined;
  return {
    state: status ? companionRunStatusLabel({ status }) : state,
    tone: attention.direct
      ? 'warn'
      : status
        ? deriveRunLifecycleView({ status }).tone
        : STATE_TONES[state],
    context: [workspace?.slotId ?? recordNode(record), primaryRepo, workspace?.branch]
      .filter(Boolean)
      .join(' · '),
    attention: attention.direct ? attentionLabel(attention.direct.reason) : '',
    ...(secondaryReposBadge ? { secondaryReposBadge } : {}),
    ...(prStackBadge ? { prStackBadge } : {}),
    ...(layers.observableWork ? { work: layers.observableWork } : {}),
    chips: [
      ...(children
        ? [
            `${counted(children, 'child', 'children')}${attention.descendantCount ? ` · ${attention.descendantCount} need you` : ''}`,
          ]
        : []),
      ...(task?.totalSteps ? [`${task.completedSteps}/${task.totalSteps} steps`] : []),
      ...links.prs.map((pr) => `${pr.repo}#${pr.number}${pr.ci ? ` ${pr.ci}` : ''}`),
      ...(!prStackBadge && links.prCount > links.prs.length
        ? [`+${links.prCount - links.prs.length} PRs`]
        : []),
      ...(links.ticketCount ? [counted(links.ticketCount, 'ticket')] : []),
      ...(links.dropCount ? [counted(links.dropCount, 'drop')] : []),
      ...leases,
    ],
  };
}

export function attentionLabel(reason: string): string {
  return reason.replaceAll('-', ' ');
}

export function leaseLabel(lease: WorkbenchLeaseSummary): string {
  const place =
    lease.role === 'holder' ? 'holds' : `waits${lease.position ? ` #${lease.position}` : ''} for`;
  return `${place} ${lease.label}${lease.windowState === 'quarantined' ? ' (quarantined)' : ''}`;
}

function counted(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Aligned with shared live/active semantics: runs by non-terminal status, chats by live state, terminals by active state. */
export function isWorkbenchRecordActive(record: WorkbenchRecord): boolean {
  if (record.foreignRedacted) return false;
  const runStatus = record.layers.run?.status;
  if (runStatus !== undefined) return !isTerminalRunStatus(runStatus);
  const state = record.current?.state;
  if (record.ref.entity === 'terminal') return state === 'active' || state === 'starting';
  return state === 'starting' || state === 'active' || state === 'idle';
}

export type SessionListItem =
  | { type: 'copilot-pinned'; card: CopilotCardModel }
  | { type: 'inspector' }
  | { type: 'watch-header'; count: number }
  | { type: 'orchestrator-watch'; entry: ResolvedWatchlistItem }
  | { type: 'watch-entry'; entry: TmuxWorkerWatchEntry }
  | { type: 'sessions-header'; hint: string; waitingCount: number }
  | {
      type: 'session-group';
      key: string;
      label: string;
      count: number;
      activeCount: number;
      attentionCount: number;
      collapsed: boolean;
    }
  | {
      type: 'session';
      record: WorkbenchRecord;
      groupMode?: SessionGroupMode;
      depth: number;
      childCount: number;
      activeChildCount: number;
      attentionChildCount: number;
      collapsed: boolean;
      compact: boolean;
    }
  | { type: 'sessions-more' }
  | { type: 'idle-shells-toggle'; hiddenCount: number; hiding: boolean }
  | TmuxWorkerListItem;

export interface SessionRowsSection {
  rows: readonly WorkbenchRecord[];
  group: SessionGroupMode;
  /** Shown under the section title, such as why it is empty. */
  hint: string;
  waitingCount: number;
  hasMore: boolean;
  collapsedGroups?: ReadonlySet<string>;
  collapsedParents?: ReadonlySet<string>;
}

interface TreeSubtreeCounts {
  total: number;
  active: number;
  attention: number;
}

/** Single bottom-up O(N) pass computing descendant and group counts without quadratic rescans. */
function indexTreeSubtrees(nodes: readonly WorkbenchTreeNode[]): {
  descendants: Map<WorkbenchTreeNode, TreeSubtreeCounts>;
  groupTotal: TreeSubtreeCounts;
} {
  const descendants = new Map<WorkbenchTreeNode, TreeSubtreeCounts>();
  const visit = (list: readonly WorkbenchTreeNode[]): TreeSubtreeCounts => {
    let total = 0;
    let active = 0;
    let attention = 0;
    for (const node of list) {
      const childCounts =
        node.children.length > 0 ? visit(node.children) : { total: 0, active: 0, attention: 0 };
      descendants.set(node, childCounts);
      total += 1 + childCounts.total;
      active += (isWorkbenchRecordActive(node.record) ? 1 : 0) + childCounts.active;
      attention += (node.record.attention.direct ? 1 : 0) + childCounts.attention;
    }
    return { total, active, attention };
  };
  return { descendants, groupTotal: visit(nodes) };
}

function flattenCollapsibleTree(
  nodes: readonly WorkbenchTreeNode[],
  descendants: ReadonlyMap<WorkbenchTreeNode, TreeSubtreeCounts>,
  collapsedParents: ReadonlySet<string> | undefined,
  compact: boolean,
  groupMode: SessionGroupMode,
): Extract<SessionListItem, { type: 'session' }>[] {
  const result: Extract<SessionListItem, { type: 'session' }>[] = [];
  const visit = (list: readonly WorkbenchTreeNode[]) => {
    for (const node of list) {
      const hasChildren = node.children.length > 0;
      const descendantCounts = descendants.get(node) ?? { total: 0, active: 0, attention: 0 };
      const collapsed = hasChildren && Boolean(collapsedParents?.has(node.record.key));
      result.push({
        type: 'session',
        record: node.record,
        groupMode,
        depth: node.depth,
        childCount: descendantCounts.total,
        activeChildCount: descendantCounts.active,
        attentionChildCount: descendantCounts.attention,
        collapsed,
        compact,
      });
      if (hasChildren && !collapsed) {
        visit(node.children);
      }
    }
  };
  visit(nodes);
  return result;
}

/** The list top to bottom; a part that is absent is not in the view's scope. */
export function buildSessionListItems(parts: {
  copilotCard?: CopilotCardModel;
  inspecting: boolean;
  orchestratorWatchItems: readonly ResolvedWatchlistItem[];
  watchEntries: readonly TmuxWorkerWatchEntry[];
  sessions?: SessionRowsSection;
  idleShells?: { hiddenCount: number; hiding: boolean };
  workerRows: readonly TmuxWorkerListItem[];
}): SessionListItem[] {
  const { copilotCard, idleShells, orchestratorWatchItems, sessions, watchEntries } = parts;
  const watchCount = orchestratorWatchItems.length + watchEntries.length;
  return [
    ...(parts.inspecting ? [{ type: 'inspector' as const }] : []),
    ...(copilotCard ? [{ type: 'copilot-pinned' as const, card: copilotCard }] : []),
    ...(watchCount ? [{ type: 'watch-header' as const, count: watchCount }] : []),
    ...orchestratorWatchItems.map((entry) => ({ type: 'orchestrator-watch' as const, entry })),
    ...watchEntries.map((entry) => ({ type: 'watch-entry' as const, entry })),
    ...(sessions ? sessionRowItems(sessions) : []),
    ...(idleShells && idleShells.hiddenCount > 0
      ? [
          {
            type: 'idle-shells-toggle' as const,
            hiddenCount: idleShells.hiddenCount,
            hiding: idleShells.hiding,
          },
        ]
      : []),
    ...parts.workerRows,
  ];
}

function sessionRowItems(section: SessionRowsSection): SessionListItem[] {
  const headed = section.group === 'project' || section.group === 'work';
  const compact = section.group === 'flat';
  return [
    { type: 'sessions-header', hint: section.hint, waitingCount: section.waitingCount },
    ...buildWorkbenchGroups(section.rows, section.group).flatMap((group): SessionListItem[] => {
      const collapsed = headed && Boolean(section.collapsedGroups?.has(group.key));
      const { descendants, groupTotal } = indexTreeSubtrees(group.nodes);
      return [
        ...(headed
          ? [
              {
                type: 'session-group' as const,
                key: group.key,
                label: group.label,
                count: group.count,
                activeCount: groupTotal.active,
                attentionCount: group.attentionCount,
                collapsed,
              },
            ]
          : []),
        ...(collapsed
          ? []
          : flattenCollapsibleTree(
              group.nodes,
              descendants,
              section.collapsedParents,
              compact,
              section.group,
            )),
      ];
    }),
    ...(section.hasMore ? [{ type: 'sessions-more' as const }] : []),
  ];
}

/** The line under the Sessions title: how to use the rows, or why there are none. */
export function sessionsHint(params: {
  facet: WorkbenchFacet;
  query: string;
  loading: boolean;
  loadedCount: number;
  shownCount: number;
}): string {
  if (params.shownCount) return 'Tap a session to open it.';
  if (params.loading) return 'Reading sessions…';
  if (params.loadedCount) return 'The project and machine filters hide every session here.';
  if (params.query.trim()) return 'No session matches this search.';
  if (params.facet === 'needs-you') return 'Nothing needs you.';
  if (params.facet === 'holding-device') return 'No session holds or waits for a device.';
  return 'No sessions here.';
}

export function panesEmptyText(params: {
  connected: boolean;
  workerFilter: WorkerPaneFilter;
  totalNodeCount: number;
  filteredNodeCount: number;
}): string {
  if (!params.connected) return '';
  if (params.totalNodeCount > 0 && params.filteredNodeCount === 0) {
    return 'No tmux sessions match the current filters.';
  }
  return params.workerFilter === 'adhoc'
    ? 'No non-Farmslot tmux panes reported by registered nodes.'
    : 'No tmux panes reported by registered nodes.';
}
