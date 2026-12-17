// ADR-079 section 4: one pure, deterministic session tree and rollup model for every surface.
import type { NativeSessionSummary } from '../rpc/native-session.js';
import { nativeSessionPrKey, nativeSessionTicketKey } from '../rpc/native-session-links.js';
import { viewChoiceField, viewTextField } from '../surfaces/view-state.js';

/** Session list grouping; `hierarchy` is the default. */
export const SESSION_GROUP_MODES = ['hierarchy', 'project', 'work', 'flat'] as const;
export type SessionGroupMode = (typeof SESSION_GROUP_MODES)[number];
export const DEFAULT_SESSION_GROUP: SessionGroupMode = 'hierarchy';
/**
 * URL state for the session list, registered in `VIEW_QUERY_PARAMETERS`. Defined here rather than
 * in the view-link schema so the cold-start bundle only carries the two key names.
 */
export const SESSION_GROUP_FIELD = viewChoiceField(
  'sessionGroup',
  DEFAULT_SESSION_GROUP,
  SESSION_GROUP_MODES,
);
/** `native.session.search` query text; empty is omitted. */
export const SESSION_SEARCH_FIELD = viewTextField('sessionQuery');

export const SESSION_GROUP_LABELS: Readonly<Record<SessionGroupMode, string>> = {
  hierarchy: 'Tree',
  project: 'Repo',
  work: 'PR / Work',
  flat: 'Flat',
};

export type SessionControlPlaneSession = Pick<
  NativeSessionSummary,
  'id' | 'executionNodeId' | 'state'
> &
  Partial<Pick<NativeSessionSummary, 'name' | 'hierarchy' | 'workLinks' | 'pendingRequestSince'>>;

export type SessionRollupStatus = 'attention' | 'running' | 'idle' | 'closed';

/** Counts over a node and every descendant beneath it. */
export interface SessionRollup {
  total: number;
  active: number;
  running: number;
  attention: number;
  status: SessionRollupStatus;
}

export interface SessionTreeNode<T extends SessionControlPlaneSession> {
  key: string;
  session: T;
  depth: number;
  /** The declared parent key when the session sits elsewhere because that parent closed or is absent. */
  promotedFrom?: string;
  children: SessionTreeNode<T>[];
  rollup: SessionRollup;
}

export interface SessionControlPlaneGroup<T extends SessionControlPlaneSession> {
  key: string;
  label: string;
  nodes: SessionTreeNode<T>[];
  rollup: SessionRollup;
}

export interface SessionControlPlaneView<T extends SessionControlPlaneSession> {
  mode: SessionGroupMode;
  label: string;
  groups: SessionControlPlaneGroup<T>[];
}

export function sessionControlPlaneKey(executionNodeId: string, sessionId: string): string {
  return `${executionNodeId}/${sessionId}`;
}

const keyOf = (session: SessionControlPlaneSession) =>
  sessionControlPlaneKey(session.executionNodeId, session.id);

function parentKeyOf(session: SessionControlPlaneSession): string | undefined {
  const parent = session.hierarchy;
  return parent
    ? sessionControlPlaneKey(parent.parentExecutionNodeId ?? 'local', parent.parentSessionId)
    : undefined;
}

const isLive = (session: SessionControlPlaneSession) => session.state !== 'closed';

export function sessionNeedsAttention(session: SessionControlPlaneSession): boolean {
  return (
    session.state === 'waiting' ||
    session.state === 'failed' ||
    Boolean(session.pendingRequestSince)
  );
}

function compareSessions(a: SessionControlPlaneSession, b: SessionControlPlaneSession): number {
  const left = `${(a.name ?? '').toLowerCase()}\u0000${keyOf(a)}`;
  const right = `${(b.name ?? '').toLowerCase()}\u0000${keyOf(b)}`;
  return left < right ? -1 : left > right ? 1 : 0;
}

function rollupStatus(rollup: Omit<SessionRollup, 'status'>): SessionRollupStatus {
  if (rollup.attention) return 'attention';
  if (rollup.running) return 'running';
  return rollup.active ? 'idle' : 'closed';
}

function sumRollups(
  rollups: readonly SessionRollup[],
  own?: SessionControlPlaneSession,
): SessionRollup {
  const counts = {
    total: own ? 1 : 0,
    active: own && isLive(own) ? 1 : 0,
    running: own && (own.state === 'running' || own.state === 'starting') ? 1 : 0,
    attention: own && sessionNeedsAttention(own) ? 1 : 0,
  };
  for (const rollup of rollups) {
    counts.total += rollup.total;
    counts.active += rollup.active;
    counts.running += rollup.running;
    counts.attention += rollup.attention;
  }
  return { ...counts, status: rollupStatus(counts) };
}

/**
 * Where a session sits: under its declared parent while that parent is live, else under the nearest
 * live ancestor, else at the root. A closed or absent parent never hides its children.
 */
function placeSession(
  session: SessionControlPlaneSession,
  byKey: ReadonlyMap<string, SessionControlPlaneSession>,
): { parent?: string; promotedFrom?: string } {
  const declared = parentKeyOf(session);
  if (!declared) return {};
  const seen = new Set([keyOf(session)]);
  let cursor: string | undefined = declared;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const ancestor = byKey.get(cursor);
    if (!ancestor) break;
    if (isLive(ancestor))
      return cursor === declared ? { parent: cursor } : { parent: cursor, promotedFrom: declared };
    cursor = parentKeyOf(ancestor);
  }
  return { promotedFrom: declared };
}

function buildTree<T extends SessionControlPlaneSession>(
  sorted: readonly T[],
): SessionTreeNode<T>[] {
  const byKey = new Map(sorted.map((session) => [keyOf(session), session]));
  const placement = new Map(
    sorted.map((session) => [keyOf(session), placeSession(session, byKey)]),
  );
  // Two live sessions naming each other would leave both unreachable; the first in order is rooted.
  for (const session of sorted) {
    const key = keyOf(session);
    const seen = new Set<string>();
    let cursor = placement.get(key)?.parent;
    while (cursor && !seen.has(cursor) && cursor !== key) {
      seen.add(cursor);
      cursor = placement.get(cursor)?.parent;
    }
    if (cursor === key) placement.set(key, { promotedFrom: parentKeyOf(session) });
  }
  const children = new Map<string | undefined, T[]>();
  for (const session of sorted) {
    const parent = placement.get(keyOf(session))?.parent;
    children.set(parent, [...(children.get(parent) ?? []), session]);
  }
  const grow = (session: T, depth: number): SessionTreeNode<T> => {
    const key = keyOf(session);
    const nested = (children.get(key) ?? []).map((child) => grow(child, depth + 1));
    const promotedFrom = placement.get(key)?.promotedFrom;
    return {
      key,
      session,
      depth,
      ...(promotedFrom ? { promotedFrom } : {}),
      children: nested,
      rollup: sumRollups(
        nested.map((child) => child.rollup),
        session,
      ),
    };
  };
  return (children.get(undefined) ?? []).map((session) => grow(session, 0));
}

function leaf<T extends SessionControlPlaneSession>(session: T): SessionTreeNode<T> {
  return { key: keyOf(session), session, depth: 0, children: [], rollup: sumRollups([], session) };
}

function workGroup(session: SessionControlPlaneSession): { key: string; label: string } | null {
  const links = session.workLinks;
  const pr = links?.prs
    .map((link) => ({ id: nativeSessionPrKey(link), link }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
  if (pr) return { key: `pr:${pr.id}`, label: `${pr.link.repo}#${pr.link.number}` };
  const ticket = links?.tickets.map(nativeSessionTicketKey).sort()[0];
  if (ticket) return { key: `ticket:${ticket}`, label: ticket.slice(ticket.indexOf(':') + 1) };
  return links?.branch ? { key: `branch:${links.branch}`, label: links.branch } : null;
}

function repoGroup(session: SessionControlPlaneSession): { key: string; label: string } | null {
  const name = session.workLinks?.repo ?? session.workLinks?.project;
  return name ? { key: `repo:${name.toLowerCase()}`, label: name } : null;
}

const UNGROUPED: Readonly<Record<'project' | 'work', string>> = {
  project: 'No repo',
  work: 'No linked work',
};

function bucketed<T extends SessionControlPlaneSession>(
  sorted: readonly T[],
  mode: 'project' | 'work',
): SessionControlPlaneGroup<T>[] {
  const pick = mode === 'project' ? repoGroup : workGroup;
  const groups = new Map<string, { label: string; sessions: T[] }>();
  for (const session of sorted) {
    const { key, label } = pick(session) ?? { key: '', label: UNGROUPED[mode] };
    const group = groups.get(key) ?? { label, sessions: [] };
    group.sessions.push(session);
    groups.set(key, group);
  }
  // Named groups sort by key; the ungrouped bucket always comes last.
  return [...groups.entries()]
    .sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : a < b ? -1 : a > b ? 1 : 0))
    .map(([key, group]) => {
      const nodes = group.sessions.map(leaf);
      return {
        key: key || 'none',
        label: group.label,
        nodes,
        rollup: sumRollups(nodes.map((node) => node.rollup)),
      };
    });
}

/** Same sessions in any input order produce the same view. Duplicate keys keep the first in order. */
export function buildSessionControlPlaneView<T extends SessionControlPlaneSession>(
  sessions: readonly T[],
  mode: SessionGroupMode = DEFAULT_SESSION_GROUP,
): SessionControlPlaneView<T> {
  const unique = new Map<string, T>();
  for (const session of [...sessions].sort(compareSessions))
    if (!unique.has(keyOf(session))) unique.set(keyOf(session), session);
  const sorted = [...unique.values()];
  const label = SESSION_GROUP_LABELS[mode];
  if (mode === 'project' || mode === 'work') return { mode, label, groups: bucketed(sorted, mode) };
  const nodes = mode === 'flat' ? sorted.map(leaf) : buildTree(sorted);
  return {
    mode,
    label,
    groups: [{ key: 'all', label, nodes, rollup: sumRollups(nodes.map((node) => node.rollup)) }],
  };
}
