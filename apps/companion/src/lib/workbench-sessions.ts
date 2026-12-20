import {
  buildWorkbenchGroups,
  decisionNeedsOperator,
  deriveRunLifecycleView,
  flattenWorkbenchTree,
  isStandaloneNativeSessionWaiting,
  type NativeSessionInfo,
  parseWorkbenchSearchQuery,
  type RunListRow,
  type SessionGroupMode,
  taskTitleText,
  type TmuxWorkerWatchEntry,
  type WorkbenchExecutionState,
  type WorkbenchFacet,
  type WorkbenchKindFilter,
  type WorkbenchLeaseSummary,
  type WorkbenchListParams,
  type WorkbenchListResult,
  type WorkbenchRecord,
  workbenchRowKey,
} from '@farmslot/protocol';

import { type GlobalFilters, normalizeFilters } from '../store/filters';
import type { ResolvedWatchlistItem, WatchlistStatusTone } from '../store/watchlist-model';

import { companionRunStatusLabel } from './run-status-display';
import {
  type CopilotCardModel,
  nativeSessionTitle,
  type WorkerPaneFilter,
} from './sessions-screen';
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

export interface SessionRowView {
  /** Empty for another principal's row, whose state is not shown. */
  state: string;
  tone: WatchlistStatusTone;
  context: string;
  attention: string;
  chips: string[];
}

export function sessionRowView(record: WorkbenchRecord): SessionRowView {
  const leases = record.leases.map(leaseLabel);
  if (record.foreignRedacted)
    return { state: '', tone: 'muted', context: '', attention: '', chips: leases };
  const { attention, layers, links, roles, workspace } = record;
  const status = layers.run?.status;
  const state = record.current?.state ?? 'closed';
  const children = roles.lead?.childCount ?? 0;
  const { task } = layers;
  return {
    state: status ? companionRunStatusLabel({ status }) : state,
    tone: attention.direct
      ? 'warn'
      : status
        ? deriveRunLifecycleView({ status }).tone
        : STATE_TONES[state],
    context: [
      workspace?.slotId ?? recordNode(record),
      workspace?.repo ?? workspace?.project,
      workspace?.branch,
    ]
      .filter(Boolean)
      .join(' · '),
    attention: attention.direct ? attentionLabel(attention.direct.reason) : '',
    chips: [
      ...(children
        ? [
            `${counted(children, 'child', 'children')}${attention.descendantCount ? ` · ${attention.descendantCount} need you` : ''}`,
          ]
        : []),
      ...(task?.totalSteps ? [`${task.completedSteps}/${task.totalSteps} steps`] : []),
      ...links.prs.map((pr) => `${pr.repo}#${pr.number}${pr.ci ? ` ${pr.ci}` : ''}`),
      ...(links.prCount > links.prs.length ? [`+${links.prCount - links.prs.length} PRs`] : []),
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

/**
 * A chat from the owner's own `native.session.list`, for a principal the gateway refuses the
 * admin-only workbench: the row shows what that inventory says and nothing else.
 */
export function ownChatRecord(session: NativeSessionInfo): WorkbenchRecord {
  const { executionNodeId, hierarchy, id, workLinks } = session;
  const ref = { entity: 'native' as const, executionNodeId, sessionId: id };
  const waiting = isStandaloneNativeSessionWaiting(session);
  const since = session.pendingRequestSince ?? '';
  return {
    key: workbenchRowKey(ref),
    ref,
    archetype: 'native-chat',
    title: session.name?.trim() || nativeSessionTitle(session),
    roles: {},
    current: { transport: 'native', executionNodeId, sessionId: id, state: chatState(session) },
    executionCount: 1,
    ...(hierarchy
      ? {
          parentKey: workbenchRowKey({
            entity: 'native',
            executionNodeId: hierarchy.parentExecutionNodeId ?? 'local',
            sessionId: hierarchy.parentSessionId,
          }),
        }
      : {}),
    links: {
      prs: (workLinks?.prs ?? []).map(({ repo, number }) => ({ repo, number })),
      prCount: workLinks?.prs.length ?? 0,
      ticketCount: workLinks?.tickets.length ?? 0,
      runCount: workLinks?.runIds.length ?? 0,
      dropCount: workLinks?.dropIds.length ?? 0,
    },
    tmuxLinkCount: 0,
    workspace: {
      project: workLinks?.project,
      repo: workLinks?.repo,
      branch: workLinks?.branch,
    },
    attention: {
      ...(waiting ? { direct: { reason: 'pending-request', since } } : {}),
      descendantCount: 0,
    },
    leases: [],
    leasesOverflow: false,
    layers: { passive: { failingChecks: 0 } },
    updatedAt: since,
    revision: '',
  };
}

/** Whether a listed run is someone else's, whose content Sessions never shows. */
export function isForeignRun(run: RunListRow, principalId: string | null): boolean {
  const owner = run.createdByPrincipalId ?? run.nativeOwnerPrincipalId;
  return Boolean(owner) && owner !== principalId;
}

/**
 * A run from `run.list`, for the same principal: the gateway lets an operator list runs, not the
 * workbench. Leases and pull request checks are only in the projection, so the row leaves them out,
 * and another principal's run is redacted as the projection redacts it.
 */
export function listedRunRecord(run: RunListRow, principalId: string | null): WorkbenchRecord {
  const ref = { entity: 'run' as const, runId: run.id };
  const base: WorkbenchRecord = {
    key: workbenchRowKey(ref),
    ref,
    archetype: 'run',
    title: 'another principal',
    roles: {},
    executionCount: 0,
    links: { prs: [], prCount: 0, ticketCount: 0, runCount: 0, dropCount: 0 },
    tmuxLinkCount: 0,
    attention: { descendantCount: 0 },
    leases: [],
    leasesOverflow: false,
    layers: { passive: { failingChecks: 0 } },
    updatedAt: run.updatedAt,
    revision: '',
  };
  if (isForeignRun(run, principalId)) return { ...base, foreignRedacted: true };
  const { origin, status } = run;
  const prs = run.prPublications ?? [];
  const decision = run.decisions.find(decisionNeedsOperator);
  const direct = decision
    ? { reason: 'decision' as const, since: decision.createdAt }
    : status === 'blocked'
      ? { reason: 'blocked' as const, since: run.updatedAt }
      : undefined;
  return {
    ...base,
    title: (run.summary ? taskTitleText(run.summary) : '') || run.ticketOrPr || run.id,
    ...(origin
      ? {
          parentKey: workbenchRowKey({
            entity: 'native',
            executionNodeId: origin.executionNodeId,
            sessionId: origin.sessionId,
          }),
        }
      : {}),
    links: {
      ...base.links,
      prs: prs.slice(0, 3).map(({ pr }) => ({ repo: pr.repo, number: pr.number })),
      prCount: prs.length,
      ticketCount: run.ticketOrPr ? 1 : 0,
    },
    workspace: {
      slotId: run.slotId || undefined,
      project: run.project,
      branch: run.branch || undefined,
    },
    attention: { ...(direct ? { direct } : {}), descendantCount: 0 },
    layers: { ...base.layers, run: { runId: run.id, status } },
  };
}

function chatState({ state }: NativeSessionInfo): WorkbenchExecutionState {
  if (state === 'running') return 'active';
  if (state === 'starting' || state === 'failed' || state === 'closed') return state;
  return state === 'closing' ? 'closed' : 'idle';
}

export type SessionListItem =
  | { type: 'copilot-pinned'; card: CopilotCardModel }
  | { type: 'inspector' }
  | { type: 'watch-header'; count: number }
  | { type: 'orchestrator-watch'; entry: ResolvedWatchlistItem }
  | { type: 'watch-entry'; entry: TmuxWorkerWatchEntry }
  | { type: 'sessions-header'; hint: string; waitingCount: number }
  | { type: 'session-group'; key: string; label: string; count: number; attentionCount: number }
  | { type: 'session'; record: WorkbenchRecord; depth: number }
  | { type: 'sessions-more' }
  | TmuxWorkerListItem;

export interface SessionRowsSection {
  rows: readonly WorkbenchRecord[];
  group: SessionGroupMode;
  /** Shown under the section title, such as why it is empty. */
  hint: string;
  waitingCount: number;
  hasMore: boolean;
}

/** The list top to bottom; a part that is absent is not in the view's scope. */
export function buildSessionListItems(parts: {
  copilotCard?: CopilotCardModel;
  inspecting: boolean;
  orchestratorWatchItems: readonly ResolvedWatchlistItem[];
  watchEntries: readonly TmuxWorkerWatchEntry[];
  sessions?: SessionRowsSection;
  workerRows: readonly TmuxWorkerListItem[];
}): SessionListItem[] {
  const { copilotCard, orchestratorWatchItems, sessions, watchEntries } = parts;
  const watchCount = orchestratorWatchItems.length + watchEntries.length;
  return [
    ...(parts.inspecting ? [{ type: 'inspector' as const }] : []),
    ...(copilotCard ? [{ type: 'copilot-pinned' as const, card: copilotCard }] : []),
    ...(watchCount ? [{ type: 'watch-header' as const, count: watchCount }] : []),
    ...orchestratorWatchItems.map((entry) => ({ type: 'orchestrator-watch' as const, entry })),
    ...watchEntries.map((entry) => ({ type: 'watch-entry' as const, entry })),
    ...(sessions ? sessionRowItems(sessions) : []),
    ...parts.workerRows,
  ];
}

function sessionRowItems(section: SessionRowsSection): SessionListItem[] {
  const headed = section.group === 'project' || section.group === 'work';
  return [
    { type: 'sessions-header', hint: section.hint, waitingCount: section.waitingCount },
    ...buildWorkbenchGroups(section.rows, section.group).flatMap((group): SessionListItem[] => [
      ...(headed
        ? [
            {
              type: 'session-group' as const,
              key: group.key,
              label: group.label,
              count: group.count,
              attentionCount: group.attentionCount,
            },
          ]
        : []),
      ...flattenWorkbenchTree(group.nodes).map(({ record, depth }) => ({
        type: 'session' as const,
        record,
        depth,
      })),
    ]),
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
