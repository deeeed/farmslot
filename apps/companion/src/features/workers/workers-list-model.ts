import {
  parseWorkbenchSearchQuery,
  SESSION_GROUP_LABELS,
  SESSION_GROUP_MODES,
  type SessionGroupMode,
  type TmuxWorkerNodeResult,
  type TmuxWorkerSummary,
  type TmuxWorkerWatchEntry,
  viewToggleMapField,
  WORKBENCH_FACET_LABELS,
  WORKBENCH_FACETS,
  WORKBENCH_KIND_FILTERS,
  type WorkbenchFacet,
  workbenchFacetCountHolds,
  type WorkbenchFacetCounts,
  type WorkbenchKindFilter,
  type WorkbenchSearchQuery,
} from '@farmslot/protocol';

import type { SegmentedControlOption } from '../../components/ui/segmented-control-model';
import type {
  CopilotCardModel,
  SessionStatusTone,
  WorkerPaneFilter,
} from '../../lib/sessions-screen';
import {
  tmuxWorkerIsShell,
  tmuxWorkerSessionKey,
  tmuxWorkerTitle,
  tmuxWorkerWatchEntrySubtitle,
  tmuxWorkerWatchEntryTitle,
} from '../../lib/tmux-workers';
import type { SessionListItem } from '../../lib/workbench-sessions';
import type { ResolvedWatchlistItem, WatchlistStatusTone } from '../../store/watchlist-model';

export const DEFAULT_HIDE_IDLE_SHELLS = true;
export const SESSIONS_FOLDS_FIELD = viewToggleMapField('folds');
const GROUP_FOLD_PREFIX = 'group:';
const PARENT_FOLD_PREFIX = 'parent:';

export type TmuxWorkerItem = Extract<SessionListItem, { type: 'worker' }>;

export interface WorkerPaneCounts {
  adhoc: number;
  all: number;
  farmslot: number;
}

export function isFarmslotWorker(worker: TmuxWorkerSummary): boolean {
  return Boolean(worker.linkedSlotId || worker.linkedRunId || worker.linkedFamilyId);
}

export function isFarmslotWatchEntry(entry: TmuxWorkerWatchEntry): boolean {
  return entry.worker
    ? isFarmslotWorker(entry.worker)
    : Boolean(entry.item.linkedSlotId || entry.item.linkedRunId || entry.item.linkedFamilyId);
}

export function workerMatchesFilter(worker: TmuxWorkerSummary, filter: WorkerPaneFilter): boolean {
  if (filter === 'all') return true;
  const farmslot = isFarmslotWorker(worker);
  return filter === 'farmslot' ? farmslot : !farmslot;
}

export function watchEntryMatchesFilter(
  entry: TmuxWorkerWatchEntry,
  filter: WorkerPaneFilter,
): boolean {
  if (filter === 'all') return true;
  const farmslot = isFarmslotWatchEntry(entry);
  return filter === 'farmslot' ? farmslot : !farmslot;
}

export function filterNodesByWorkerPane(
  nodes: readonly TmuxWorkerNodeResult[],
  filter: WorkerPaneFilter,
): TmuxWorkerNodeResult[] {
  return nodes
    .map((node) => ({
      ...node,
      workers: node.workers.filter((worker) => workerMatchesFilter(worker, filter)),
    }))
    .filter((node) => !node.ok || node.workers.length > 0);
}

/** True only when a pane is an uninstrumented shell explicitly observed as idle. */
export function isIdleTmuxShell(worker: TmuxWorkerSummary): boolean {
  return (
    tmuxWorkerIsShell(worker) && !worker.status.requiresAttention && worker.status.state === 'idle'
  );
}

export interface IdleShellFilterResult {
  nodes: TmuxWorkerNodeResult[];
  idleShellCount: number;
  hiddenIdleShellCount: number;
}

/**
 * Hides tmux sessions whose panes are all explicitly idle shells so `idleShellCount` matches
 * the exact top-level rows revealed when toggling `Show` (never counting collapsed siblings
 * inside active agent sessions or explicitly opened/exempted sessions).
 */
export function filterNodesByIdleShells(
  nodes: readonly TmuxWorkerNodeResult[],
  hideIdleShells: boolean,
  exemptSessionKeys?: ReadonlySet<string>,
): IdleShellFilterResult {
  const idleSessionKeys = new Set<string>();
  for (const node of nodes) {
    if (!node.ok) continue;
    const bySession = new Map<string, TmuxWorkerSummary[]>();
    for (const worker of node.workers) {
      const sessionKey = tmuxWorkerSessionKey(node.nodeId, worker.ref.session ?? '');
      const list = bySession.get(sessionKey);
      if (list) list.push(worker);
      else bySession.set(sessionKey, [worker]);
    }
    for (const [sessionKey, panes] of bySession) {
      if (exemptSessionKeys?.has(sessionKey)) continue;
      if (panes.length > 0 && panes.every(isIdleTmuxShell)) {
        idleSessionKeys.add(sessionKey);
      }
    }
  }
  const idleShellCount = idleSessionKeys.size;
  if (!hideIdleShells || idleShellCount === 0) {
    return {
      nodes: nodes.slice(),
      idleShellCount,
      hiddenIdleShellCount: 0,
    };
  }
  const filtered = nodes
    .map((node) =>
      node.ok
        ? {
            ...node,
            workers: node.workers.filter(
              (worker) =>
                !idleSessionKeys.has(tmuxWorkerSessionKey(node.nodeId, worker.ref.session ?? '')),
            ),
          }
        : node,
    )
    .filter((node) => !node.ok || node.workers.length > 0);
  return {
    nodes: filtered,
    idleShellCount,
    hiddenIdleShellCount: idleShellCount,
  };
}

export function readCollapsedSessionFolds(folds: Readonly<Record<string, boolean>>): {
  collapsedGroups: Set<string>;
  collapsedParents: Set<string>;
} {
  const collapsedGroups = new Set<string>();
  const collapsedParents = new Set<string>();
  for (const [id, collapsed] of Object.entries(folds)) {
    if (!collapsed) continue;
    if (id.startsWith(GROUP_FOLD_PREFIX)) collapsedGroups.add(id.slice(GROUP_FOLD_PREFIX.length));
    else if (id.startsWith(PARENT_FOLD_PREFIX))
      collapsedParents.add(id.slice(PARENT_FOLD_PREFIX.length));
  }
  return { collapsedGroups, collapsedParents };
}

export function toggleCollapsedFold(
  folds: Readonly<Record<string, boolean>>,
  kind: 'group' | 'parent',
  key: string,
): Readonly<Record<string, boolean>> {
  const entryKey = `${kind === 'group' ? GROUP_FOLD_PREFIX : PARENT_FOLD_PREFIX}${key}`;
  const next = { ...folds };
  if (next[entryKey]) delete next[entryKey];
  else next[entryKey] = true;
  return next;
}

export function toggleKeyInSet(keys: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(keys);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

export function formatActiveTotalCount(activeCount: number, totalCount: number): string {
  return `${activeCount}/${totalCount} active`;
}

export function formatTreeChildrenSummary(
  activeCount: number,
  totalCount: number,
  collapsed: boolean,
): string {
  const noun = totalCount === 1 ? 'child' : 'children';
  return `${formatActiveTotalCount(activeCount, totalCount)} · ${totalCount} ${noun}${collapsed ? ' hidden' : ''}`;
}

export function formatIdleShellsPillLabel(count: number, hiding: boolean): string {
  const noun = count === 1 ? 'idle shell' : 'idle shells';
  return hiding ? `${count} ${noun} hidden · Show` : `Showing ${count} ${noun} · Hide`;
}

export interface SubBarFilterSummary {
  label: string;
  active: boolean;
  needsAttentionDot: boolean;
}

const SHORT_FACET_LABELS: Readonly<Record<WorkbenchFacet, string>> = {
  all: 'All',
  'needs-you': 'Needs you',
  runs: 'Runs',
  chats: 'Chats',
  tmux: 'Tmux',
  'holding-device': 'Device',
};

export function formatSubBarFilterSummary(params: {
  facet: WorkbenchFacet;
  kind: WorkbenchKindFilter;
  needsYouCount?: number;
  activeFacetCount?: number;
}): SubBarFilterSummary {
  const { activeFacetCount, facet, kind, needsYouCount } = params;
  const base = SHORT_FACET_LABELS[facet];
  // An older gateway counts before `kind` filtering, so omit the count when `kind` narrows it.
  const countSuffix =
    activeFacetCount !== undefined && facet !== 'all' && kind === 'all'
      ? ` ${activeFacetCount}`
      : '';
  const kindSuffix = kind !== 'all' ? ` · ${KIND_LABELS[kind]}` : '';
  return {
    label: `${base}${countSuffix}${kindSuffix}`,
    active: facet !== 'all' || kind !== 'all',
    needsAttentionDot: facet !== 'needs-you' && (needsYouCount ?? 0) > 0,
  };
}

export function countWorkerPanes(workers: readonly TmuxWorkerSummary[]): WorkerPaneCounts {
  const farmslot = workers.filter(isFarmslotWorker).length;
  return {
    adhoc: workers.length - farmslot,
    all: workers.length,
    farmslot,
  };
}

export function normalizeBadgeTone(
  tone: SessionStatusTone | WatchlistStatusTone,
): SessionStatusTone {
  if (tone === 'running' || tone === 'ok') return 'ok';
  if (tone === 'warn' || tone === 'fail') return 'warn';
  return 'muted';
}

export function formatWorkerRowTitle(item: TmuxWorkerItem): string {
  const { worker } = item;
  if (item.role === 'primary') return tmuxWorkerTitle(worker);
  const window = worker.ref.window ?? '0';
  const pane = worker.ref.pane ?? '0';
  const paneLabel = `${window}:${pane}`;
  const windowName = worker.ref.windowName;
  const command = worker.command;
  if (windowName) {
    return `${windowName} · ${command ?? `pane ${paneLabel}`}`;
  }
  return worker.title || command || `pane ${paneLabel}`;
}

export function formatSiblingExpandLabel(expanded: boolean, siblingCount: number): string {
  const verb = expanded ? 'Hide' : 'Show';
  const noun = siblingCount === 1 ? 'pane' : 'panes';
  return `${verb} ${siblingCount} other ${noun}`;
}

/** A facet says how many rows it holds only when the read on screen counted them. */
export function buildFacetOptions(
  counts: Readonly<Partial<WorkbenchFacetCounts>>,
  kind: WorkbenchKindFilter,
): readonly SegmentedControlOption<WorkbenchFacet>[] {
  return WORKBENCH_FACETS.map((value) => {
    const label = WORKBENCH_FACET_LABELS[value];
    const count = workbenchFacetCountHolds(value, kind) ? counts[value] : undefined;
    return {
      value,
      label: count === undefined ? label : `${label} ${count}`,
      testID: `sessions-filter-${value}`,
    };
  });
}

const KIND_LABELS: Readonly<Record<WorkbenchKindFilter, string>> = {
  all: 'Any kind',
  run: 'Runs',
  native: 'Chats',
  terminal: 'Tmux',
};

export const KIND_OPTIONS: readonly SegmentedControlOption<WorkbenchKindFilter>[] =
  WORKBENCH_KIND_FILTERS.map((value) => ({
    value,
    label: KIND_LABELS[value],
    testID: `sessions-kind-${value}`,
  }));

export const SESSION_GROUP_OPTIONS: readonly SegmentedControlOption<SessionGroupMode>[] =
  SESSION_GROUP_MODES.map((mode) => ({
    value: mode,
    label: SESSION_GROUP_LABELS[mode],
    testID: `companion-sessions-group-${mode}`,
  }));

/** Runs, Chats and Tmux each hold one kind; the kind row shows where it narrows something. */
export function showsKindFilter(facet: WorkbenchFacet, kind: WorkbenchKindFilter): boolean {
  return kind !== 'all' || facet === 'needs-you' || facet === 'holding-device';
}

export function buildWorkerFilterOptions(
  counts: Readonly<WorkerPaneCounts>,
): readonly SegmentedControlOption<WorkerPaneFilter>[] {
  return [
    {
      value: 'adhoc',
      label: `Non-Farmslot ${counts.adhoc}`,
    },
    {
      value: 'farmslot',
      label: `Farmslot ${counts.farmslot}`,
    },
    {
      value: 'all',
      label: `All tmux ${counts.all}`,
    },
  ];
}

export function sessionItemType(
  item: SessionListItem,
): SessionListItem['type'] | 'session-compact' {
  if (item.type === 'session' && item.compact) return 'session-compact';
  return item.type;
}

export function sessionItemKeyExtractor(item: SessionListItem, index: number): string {
  if (item.type === 'session-group') return `group:${item.key}`;
  if (item.type === 'session') return item.record.key;
  if (item.type === 'orchestrator-watch') return `orchestrator-watch:${item.entry.item.id}`;
  if (item.type === 'watch-entry') return `watch:${item.entry.id}`;
  if (item.type === 'header') return `node:${item.node.nodeId}`;
  if (item.type === 'window') return `window:${item.windowKey}`;
  if (item.type === 'worker') {
    return `worker:${item.worker.ref.nodeId}:${item.worker.ref.target}:${index}`;
  }
  return item.type;
}

type WatchQueryKind = NonNullable<WorkbenchSearchQuery['kind']>;

/** What a watched card can be searched by, in the Sessions search grammar. */
interface WatchSearchFacts {
  kinds: readonly WatchQueryKind[];
  active: boolean;
  runIds: readonly (string | undefined)[];
  branch?: string;
  text: readonly (string | undefined)[];
}

/**
 * Whether a watched card answers every qualifier and word of a parsed Sessions search. Cards carry
 * no PR, ticket, repo, artifact, parent, prompt or lease facts, so those qualifiers never match.
 */
export function watchCardMatchesQuery(
  facts: WatchSearchFacts,
  query: WorkbenchSearchQuery,
): boolean {
  if (query.kind && !facts.kinds.includes(query.kind)) return false;
  if (query.state && (query.state === 'active') !== facts.active) return false;
  if (query.run && !facts.runIds.includes(query.run)) return false;
  if (query.branch && facts.branch?.toLowerCase() !== query.branch.toLowerCase()) return false;
  if (query.pr || query.ticket || query.repo || query.artifact || query.parent) return false;
  if (query.prompt || query.lease) return false;
  const haystack = facts.text.filter(Boolean).join(' ').toLowerCase();
  return query.text.every((token) => haystack.includes(token.toLowerCase()));
}

/**
 * Only what the card shows is searched: a redacted run keeps its saved pin underneath, and matching
 * its title, slot or full run id would reveal what the card hides.
 */
function orchestratorWatchFacts(entry: ResolvedWatchlistItem): WatchSearchFacts {
  const { item } = entry;
  const runIds = entry.redacted || item.kind === 'slot' ? [] : [item.runId];
  return {
    kinds: item.kind === 'run' ? ['run'] : item.kind === 'native' ? ['native', 'chat'] : [],
    active: entry.live,
    runIds,
    text: [entry.title, entry.subtitle, entry.statusLabel, ...runIds],
  };
}

function tmuxWatchFacts(entry: TmuxWorkerWatchEntry): WatchSearchFacts {
  const { item, worker } = entry;
  const runIds = [item.linkedRunId, worker?.linkedRunId];
  return {
    kinds: ['terminal'],
    active: entry.live,
    runIds,
    branch: item.branch,
    text: [
      tmuxWorkerWatchEntryTitle(entry),
      tmuxWorkerWatchEntrySubtitle(entry),
      entry.ref.target,
      entry.ref.nodeId,
      item.linkedSlotId,
      ...runIds,
    ],
  };
}

function copilotFacts(card: CopilotCardModel): WatchSearchFacts {
  return {
    kinds: ['copilot', 'native', 'chat'],
    active: card.active,
    runIds: [],
    text: ['copilot co-pilot', card.title, card.statusLine, card.modelLine, card.statusLabel],
  };
}

/**
 * Narrows the pinned Co-Pilot card and both Watchlist sources to the session search, so a query
 * shows only matching cards and the Watchlist header drops out when none match.
 */
export function filterWatchSectionBySearch(params: {
  query: string;
  copilotCard: CopilotCardModel | undefined;
  orchestratorWatchItems: readonly ResolvedWatchlistItem[];
  watchEntries: readonly TmuxWorkerWatchEntry[];
}): {
  copilotCard: CopilotCardModel | undefined;
  orchestratorWatchItems: readonly ResolvedWatchlistItem[];
  watchEntries: readonly TmuxWorkerWatchEntry[];
} {
  const typed = params.query.trim();
  if (!typed) {
    return {
      copilotCard: params.copilotCard,
      orchestratorWatchItems: params.orchestratorWatchItems,
      watchEntries: params.watchEntries,
    };
  }
  // Text the grammar refuses shows the search error and no rows; watched cards follow suit.
  const parsed = parseWorkbenchSearchQuery(typed);
  const matches = (facts: WatchSearchFacts) =>
    parsed.ok && watchCardMatchesQuery(facts, parsed.value);
  return {
    copilotCard:
      params.copilotCard && matches(copilotFacts(params.copilotCard))
        ? params.copilotCard
        : undefined,
    orchestratorWatchItems: params.orchestratorWatchItems.filter((entry) =>
      matches(orchestratorWatchFacts(entry)),
    ),
    watchEntries: params.watchEntries.filter((entry) => matches(tmuxWatchFacts(entry))),
  };
}
