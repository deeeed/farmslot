// ADR-079 section 4: one pure, deterministic session tree and rollup model for every surface.
import { formatRelativeLivenessAge } from '../native-session-models/session-liveness.js';
import { dropDisplayTitle, type DropItem, type DropKindBadge, dropKindBadge } from '../rpc/clip.js';
import type { NativeSessionSummary } from '../rpc/native-session.js';
import {
  nativeSessionPrKey,
  nativeSessionTicketKey,
  type NativeSessionWorkLinks,
  type NativeSessionWorkLinksInput,
  type NativeSessionWorkLinksRemoval,
  resolveNativeSessionRepos,
  sortNativeSessionPrs,
} from '../rpc/native-session-links.js';
import {
  type NativeSessionSearchQuery,
  parseNativeSessionSearchQuery,
} from '../rpc/native-session-search.js';
import { nativeSessionHasPendingRequest } from '../rpc/native-session-supervision.js';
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
  Partial<
    Pick<
      NativeSessionSummary,
      | 'name'
      | 'hierarchy'
      | 'workLinks'
      | 'cwdGit'
      | 'secondaryRepos'
      | 'secondaryRepoCount'
      | 'prCount'
      | 'pendingRequestSince'
      | 'queuedCount'
    >
  >;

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
  return session.state === 'failed' || nativeSessionHasPendingRequest(session);
}

function sessionIsRunning(session: SessionControlPlaneSession): boolean {
  return (
    session.state === 'running' ||
    session.state === 'starting' ||
    (session.state === 'waiting' && !nativeSessionHasPendingRequest(session)) ||
    (session.state === 'idle' && (session.queuedCount ?? 0) > 0)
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
    running: own && sessionIsRunning(own) ? 1 : 0,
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

/** Lists each subtree where its best-ranked session would sit, so no parent buries a match. */
function orderByBestMatch<T extends SessionControlPlaneSession>(
  nodes: SessionTreeNode<T>[],
  position: ReadonlyMap<string, number>,
): number {
  const best = new Map(
    nodes.map((node) => [
      node,
      Math.min(position.get(node.key) ?? Infinity, orderByBestMatch(node.children, position)),
    ]),
  );
  nodes.sort((a, b) => (best.get(a) ?? Infinity) - (best.get(b) ?? Infinity));
  return Math.min(Infinity, ...best.values());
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
  const extra = session.secondaryRepos?.map((repo) => ({ repo }));
  const name = resolveNativeSessionRepos(session.workLinks, session.cwdGit, extra).primaryRepo;
  return name ? { key: `repo:${name.toLowerCase()}`, label: name } : null;
}

const UNGROUPED: Readonly<Record<'project' | 'work', string>> = {
  project: 'No repo',
  work: 'No linked work',
};

function bucketed<T extends SessionControlPlaneSession>(
  sorted: readonly T[],
  mode: 'project' | 'work',
  ranked: boolean,
): SessionControlPlaneGroup<T>[] {
  const pick = mode === 'project' ? repoGroup : workGroup;
  const groups = new Map<string, { label: string; sessions: T[] }>();
  for (const session of sorted) {
    const { key, label } = pick(session) ?? { key: '', label: UNGROUPED[mode] };
    const group = groups.get(key) ?? { label, sessions: [] };
    group.sessions.push(session);
    groups.set(key, group);
  }
  const entries = [...groups.entries()];
  // Ranked groups keep the order of their best match. Otherwise named groups sort by key and the
  // ungrouped bucket comes last.
  if (!ranked)
    entries.sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : a < b ? -1 : a > b ? 1 : 0));
  return entries.map(([key, group]) => {
    const nodes = group.sessions.map(leaf);
    return {
      key: key || 'none',
      label: group.label,
      nodes,
      rollup: sumRollups(nodes.map((node) => node.rollup)),
    };
  });
}

/**
 * Same sessions in any input order produce the same view. `ranked` sessions are search results,
 * best match first, and keep that order instead. Duplicate keys keep the first in order.
 */
export function buildSessionControlPlaneView<T extends SessionControlPlaneSession>(
  sessions: readonly T[],
  mode: SessionGroupMode = DEFAULT_SESSION_GROUP,
  ranked = false,
): SessionControlPlaneView<T> {
  const unique = new Map<string, T>();
  for (const session of ranked ? sessions : [...sessions].sort(compareSessions))
    if (!unique.has(keyOf(session))) unique.set(keyOf(session), session);
  const sorted = [...unique.values()];
  const label = SESSION_GROUP_LABELS[mode];
  if (mode === 'project' || mode === 'work')
    return { mode, label, groups: bucketed(sorted, mode, ranked) };
  const nodes = mode === 'flat' ? sorted.map(leaf) : buildTree(sorted);
  if (ranked) orderByBestMatch(nodes, new Map(sorted.map((session, i) => [keyOf(session), i])));
  return {
    mode,
    label,
    groups: [{ key: 'all', label, nodes, rollup: sumRollups(nodes.map((node) => node.rollup)) }],
  };
}

// ADR-079 section 3: one work-link model, shared by every client.

export type SessionWorkLinkKind = 'pr' | 'ticket' | 'run' | 'drop';

export const SESSION_WORK_LINK_HINT =
  'PR URL, owner/name#123, ABC-123 or jira:ABC-123 (optionally followed by its URL), run:<id>, artifact:<drop id>';

export type SessionWorkLinkInput =
  | { ok: true; add: NativeSessionWorkLinksInput }
  | { ok: false; error: string };

const LINK_QUALIFIER: Readonly<Record<SessionWorkLinkKind, string>> = {
  pr: 'pr',
  ticket: 'ticket',
  run: 'run',
  drop: 'artifact',
};

function linkFromQuery(
  query: NativeSessionSearchQuery,
  defaultRepo: string | undefined,
): SessionWorkLinkInput | undefined {
  const [url, ...extra] = query.text;
  const ticketUrl = query.ticket && url?.startsWith('https://') && !extra.length ? url : undefined;
  if (query.text.length && !ticketUrl)
    return { ok: false, error: `Unrecognized link text: ${query.text.join(' ')}` };
  if (query.pr) {
    const repo = query.pr.repo ?? defaultRepo;
    if (!repo) return { ok: false, error: 'Give the PR as owner/name#number or a PR URL.' };
    const host = query.pr.host ?? 'github.com';
    const number = query.pr.number;
    const pr = { host, repo, number, url: `https://${host}/${repo}/pull/${number}` };
    return { ok: true, add: { prs: [pr] } };
  }
  if (query.ticket) {
    const split = query.ticket.indexOf(':');
    const tracker = split > 0 ? query.ticket.slice(0, split) : 'jira';
    const key = query.ticket.slice(split + 1);
    return {
      ok: true,
      add: { tickets: [{ tracker, key, ...(ticketUrl ? { url: ticketUrl } : {}) }] },
    };
  }
  if (query.run) return { ok: true, add: { runIds: [query.run] } };
  if (query.artifact) return { ok: true, add: { dropIds: [query.artifact] } };
  return undefined;
}

/**
 * Reads one link with the `native.session.search` qualifier grammar. Without `kind`, a value with
 * no qualifier is tried as a PR, then as a ticket, so a pasted PR URL or ticket key needs no prefix.
 */
export function parseSessionWorkLinkInput(
  raw: string,
  options: { defaultRepo?: string; kind?: SessionWorkLinkKind } = {},
): SessionWorkLinkInput {
  const text = raw.trim();
  if (!text) return { ok: false, error: 'Enter a PR, ticket, run, or drop to link.' };
  const candidates = options.kind
    ? [`${LINK_QUALIFIER[options.kind]}:${text}`]
    : /^(?:pr|ticket|run|artifact):/i.test(text)
      ? [text]
      : [`pr:${text}`, `ticket:${text}`];
  let failure: SessionWorkLinkInput | undefined;
  for (const candidate of candidates) {
    const parsed = parseNativeSessionSearchQuery(candidate);
    if (!parsed.ok) {
      failure ??= { ok: false, error: parsed.error };
      continue;
    }
    const link = linkFromQuery(parsed.value, options.defaultRepo);
    if (link?.ok) return link;
    failure ??= link;
  }
  return failure ?? { ok: false, error: `Not a link: ${SESSION_WORK_LINK_HINT}.` };
}

export interface SessionWorkLinkItem {
  kind: SessionWorkLinkKind;
  id: string;
  label: string;
  /** Auto-attached; removing it records a dismissal so auto-attachment never re-adds it. */
  auto: boolean;
  /** Web destination for PRs and tickets that carry one; runs and drops open in-app. */
  url?: string;
  remove: NativeSessionWorkLinksRemoval;
  /** Set on drop rows resolved against the drop list. */
  badge?: DropKindBadge;
  /** Relative age of a resolved drop's latest revision, e.g. `3h ago`. */
  age?: string;
}

export function sessionWorkLinkItems(
  links: NativeSessionWorkLinks | undefined,
): SessionWorkLinkItem[] {
  if (!links) return [];
  return [
    ...sortNativeSessionPrs(links.prs).map(({ host, repo, number, url, source }) => ({
      kind: 'pr' as const,
      id: nativeSessionPrKey({ host, repo, number }),
      label: `${repo}#${number}`,
      auto: source === 'auto',
      url,
      remove: { prs: [{ host, repo, number }] },
    })),
    ...links.tickets.map(({ tracker, key, url, source }) => ({
      kind: 'ticket' as const,
      id: nativeSessionTicketKey({ tracker, key }),
      label: key,
      auto: source === 'auto',
      ...(url ? { url } : {}),
      remove: { tickets: [{ tracker, key }] },
    })),
    ...links.runIds.map((id) => ({
      kind: 'run' as const,
      id,
      label: `run ${id.slice(0, 8)}`,
      auto: false,
      remove: { runIds: [id] },
    })),
    ...links.dropIds.map((id) => ({
      kind: 'drop' as const,
      id,
      label: `drop ${id.slice(0, 8)}`,
      auto: false,
      remove: { dropIds: [id] },
    })),
  ];
}

/** `1 drop` / `28 drops`. */
export function sessionDropCountLabel(count: number): string {
  return `${count} ${count === 1 ? 'drop' : 'drops'}`;
}

/** Compact card chips: one per PR, ticket and run, with every drop folded into one count chip. */
export function sessionWorkLinkChipLabels(links: NativeSessionWorkLinks | undefined): string[] {
  const drops = links?.dropIds.length ?? 0;
  const others = sessionWorkLinkItems(links)
    .filter((item) => item.kind !== 'drop')
    .map((item) => item.label);
  return drops ? [sessionDropCountLabel(drops), ...others] : others;
}

/**
 * Gives drop rows the drop's display title, kind badge and age. A drop id that names no
 * listed drop, by id or slug, keeps its short-id label.
 */
export function resolveSessionWorkLinkDrops<T extends SessionWorkLinkItem>(
  items: readonly T[],
  drops: readonly DropItem[] | undefined,
  nowMs = Date.now(),
): T[] {
  if (!drops?.length || !items.some((item) => item.kind === 'drop')) return [...items];
  const byRef = new Map<string, DropItem>();
  for (const drop of drops) byRef.set(drop.id, drop);
  for (const drop of drops) if (drop.slug && !byRef.has(drop.slug)) byRef.set(drop.slug, drop);
  return items.map((item) => {
    const drop = item.kind === 'drop' ? byRef.get(item.id) : undefined;
    if (!drop) return item;
    const at = Date.parse(drop.updatedAt ?? drop.createdAt);
    return {
      ...item,
      label: dropDisplayTitle(drop),
      badge: dropKindBadge(drop),
      ...(Number.isFinite(at) ? { age: formatRelativeLivenessAge(nowMs - at) } : {}),
    };
  });
}
