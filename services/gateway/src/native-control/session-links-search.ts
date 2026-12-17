// ADR-079 section 3: `native.session.search` over the derived session-links index only. Every
// clause reads `sessions_meta`, the link tables, or FTS5; no `.journal` file is ever opened.
import { performance } from 'node:perf_hooks';
import type { SQLInputValue } from 'node:sqlite';

import {
  Methods,
  type NativeSessionListResult,
  type NativeSessionSearchHit,
  type NativeSessionSearchMatchReason,
  type NativeSessionSearchResult,
  nativeSessionSearchState,
  type NormalizedNativeSessionSearch,
  normalizeNativeSessionSearchParams,
  type Principal,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { authorizeNativeCaller, nativeSessionRoute } from '../methods/native-session.js';
import {
  isStandaloneAdmin,
  nativeRouteOwner,
  standaloneOwners,
} from '../security/native-standalone.js';

import { sessionLinks } from './session-links.js';
import type { SessionLinksIndex } from './session-links-store.js';

/** One owned `(node, owner)` pair; an omitted node means every node of that owner. */
export interface SessionSearchScope {
  executionNodeId?: string;
  owner: string;
}

/** Live state per `<node>/<sessionId>`, plus nodes whose state could not be read. */
export interface SessionSearchLiveState {
  active: ReadonlySet<string>;
  unavailableNodes: readonly string[];
}

type Emit = (event: string, payload: unknown) => void;
const LINK_TABLES = {
  prs: 'session_prs',
  tickets: 'session_tickets',
  runs: 'session_runs',
  drops: 'session_drops',
} as const;
const TEXT_FIELDS = [
  ['title', 'title'],
  ['lane_label', 'laneLabel'],
  ['opening_prompt_snippet', 'openingPrompt'],
  ['branch', 'branch'],
] as const;
const like = (value: string) => value.replace(/[\\%_]/g, (char) => `\\${char}`);
const linked = (table: string, predicate: string) =>
  `EXISTS (SELECT 1 FROM ${table} l WHERE l.meta_id = m.id AND l.link_key ${predicate})`;

class Clauses {
  readonly where: string[] = [];
  readonly params: Record<string, SQLInputValue> = {};
  add(sql: string, values: Record<string, SQLInputValue> = {}): void {
    this.where.push(sql);
    Object.assign(this.params, values);
  }
}

function addQualifiers(
  clauses: Clauses,
  { query }: NormalizedNativeSessionSearch,
  live?: SessionSearchLiveState,
): void {
  if (query.repo)
    clauses.add(
      `(lower(m.repo) = :repo OR ${linked(LINK_TABLES.prs, "LIKE :repoPr ESCAPE '\\'")})`,
      { repo: query.repo, repoPr: `%/${like(query.repo)}#%` },
    );
  if (query.pr)
    clauses.add(linked(LINK_TABLES.prs, "LIKE :pr ESCAPE '\\'"), {
      pr: query.pr.repo ? `%/${like(query.pr.repo)}#${query.pr.number}` : `%#${query.pr.number}`,
    });
  if (query.ticket)
    clauses.add(
      query.ticket.includes(':')
        ? linked(LINK_TABLES.tickets, '= :ticket')
        : linked(LINK_TABLES.tickets, "LIKE :ticket ESCAPE '\\'"),
      { ticket: query.ticket.includes(':') ? query.ticket : `%:${like(query.ticket)}` },
    );
  if (query.branch) clauses.add('lower(m.branch) = lower(:branch)', { branch: query.branch });
  if (query.run) clauses.add(linked(LINK_TABLES.runs, '= :run'), { run: query.run });
  if (query.artifact)
    clauses.add(linked(LINK_TABLES.drops, '= :artifact'), { artifact: query.artifact });
  if (query.parent) clauses.add('m.parent_session_id LIKE :parent', { parent: `${query.parent}%` });
  if (query.state && live) {
    // A node whose live state is unknown matches neither `active` nor `closed`.
    clauses.add(
      `m.execution_node_id NOT IN (SELECT value FROM json_each(:unavailable)) AND
        (m.execution_node_id || '/' || m.session_id) ${query.state === 'active' ? '' : 'NOT'} IN
        (SELECT value FROM json_each(:active))`,
      {
        unavailable: JSON.stringify(live.unavailableNodes),
        active: JSON.stringify([...live.active]),
      },
    );
  }
}

/** Free text: FTS5 prefix terms, or the same fields scanned with LIKE on SQLite without FTS5. */
function addText(clauses: Clauses, tokens: readonly string[], fts: boolean): void {
  if (!tokens.length) return;
  if (fts) {
    const match = tokens.map((token) => `"${token.replaceAll('"', '""')}"*`).join(' ');
    clauses.add('sessions_fts MATCH :match', { match });
    return;
  }
  tokens.forEach((token, i) => {
    const field = TEXT_FIELDS.map(([column]) => `m.${column} LIKE :t${i} ESCAPE '\\'`);
    const links = Object.values(LINK_TABLES).map((table) =>
      linked(table, `LIKE :t${i} ESCAPE '\\'`),
    );
    clauses.add(`(${[...field, ...links].join(' OR ')})`, { [`t${i}`]: `%${like(token)}%` });
  });
}

function reasons(
  row: Record<string, unknown>,
  { query }: NormalizedNativeSessionSearch,
  tokens: readonly string[],
): NativeSessionSearchMatchReason[] {
  const found: NativeSessionSearchMatchReason[] = [];
  const lowered = tokens.map((token) => token.toLowerCase());
  const hit = (value: unknown) =>
    typeof value === 'string' && lowered.some((token) => value.toLowerCase().includes(token));
  for (const [column, reason] of TEXT_FIELDS) if (hit(row[column])) found.push(reason);
  if (Object.keys(LINK_TABLES).some((kind) => hit(row[`${kind}_keys`]))) found.push('link');
  if (tokens.length && !found.length) found.push('text');
  for (const key of [
    'repo',
    'pr',
    'ticket',
    'branch',
    'run',
    'artifact',
    'parent',
    'state',
  ] as const)
    if (query[key] !== undefined) found.push(key);
  return found;
}

const optional = (key: string, value: unknown) =>
  typeof value === 'string' && value ? { [key]: value } : {};

/**
 * Runs one search inside the caller's ADR-051 scope. Scope rows are filtered in the same WHERE as
 * the match, so a foreign session never reaches ranking or the limit.
 */
export function searchSessionLinks(
  index: SessionLinksIndex,
  scopes: readonly SessionSearchScope[],
  search: NormalizedNativeSessionSearch,
  live?: SessionSearchLiveState,
): Omit<NativeSessionSearchResult, 'elapsedMs'> {
  const tokens = search.query.text.filter((token) => /[\p{L}\p{N}]/u.test(token));
  const fts = index.ftsEnabled && tokens.length > 0;
  const clauses = new Clauses();
  clauses.add(
    `EXISTS (SELECT 1 FROM json_each(:scope) s
      WHERE json_extract(s.value, '$[1]') = m.owner_principal_id
        AND coalesce(json_extract(s.value, '$[0]'), m.execution_node_id) = m.execution_node_id)`,
    { scope: JSON.stringify(scopes.map((scope) => [scope.executionNodeId ?? null, scope.owner])) },
  );
  addText(clauses, tokens, index.ftsEnabled);
  addQualifiers(clauses, search, live);
  const keys = Object.entries(LINK_TABLES).map(
    ([kind, table]) =>
      `(SELECT group_concat(link_key, ' ') FROM ${table} WHERE meta_id = m.id) AS ${kind}_keys`,
  );
  const rows = index.select(
    `SELECT m.execution_node_id, m.session_id, m.title, m.lane_label, m.parent_session_id,
        m.project, m.repo, m.branch, m.opening_prompt_snippet, m.updated_at, ${keys.join(', ')}
      FROM sessions_meta m ${fts ? 'JOIN sessions_fts f ON f.rowid = m.id' : ''}
      WHERE ${clauses.where.join(' AND ')}
      ORDER BY ${fts ? 'f.rank, ' : ''}m.updated_at DESC, m.id
      LIMIT :limit`,
    { ...clauses.params, limit: search.limit + 1 },
  );
  const hits = rows.slice(0, search.limit).map((row): NativeSessionSearchHit => {
    const executionNodeId = String(row.execution_node_id);
    const sessionId = String(row.session_id);
    return {
      sessionId,
      executionNodeId,
      ...optional('title', row.title),
      ...optional('laneLabel', row.lane_label),
      ...optional('parentSessionId', row.parent_session_id),
      ...optional('project', row.project),
      ...optional('repo', row.repo),
      ...optional('branch', row.branch),
      ...(search.query.state && live
        ? { state: live.active.has(`${executionNodeId}/${sessionId}`) ? 'active' : 'closed' }
        : {}),
      updatedAt: String(row.updated_at),
      matchReasons: reasons(row, search, tokens),
    };
  });
  return {
    hits,
    truncated: rows.length > search.limit,
    engine: index.ftsEnabled ? 'fts5' : 'like',
  };
}

/** The caller's owned scopes, resolved exactly as `native.session.list` resolves them. */
function searchScopes(principal: Principal, executionNodeId?: string): SessionSearchScope[] {
  if (executionNodeId !== undefined)
    return [{ executionNodeId, owner: nativeRouteOwner(principal, executionNodeId) }];
  if (isStandaloneAdmin(principal))
    return [...standaloneOwners(principal)].map(([node, owner]) => ({
      executionNodeId: node,
      owner,
    }));
  return [{ owner: nativeRouteOwner(principal, 'local') }];
}

/** Only `state:` needs live state; it comes from the host inventory, never from journals. */
async function liveState(
  executionNodeId: string | undefined,
  principal: Principal,
  emit: Emit,
): Promise<SessionSearchLiveState> {
  const listed = (await nativeSessionRoute(
    Methods.NATIVE_SESSION_LIST,
    executionNodeId === undefined ? {} : { executionNodeId },
    principal,
    emit,
  )) as NativeSessionListResult;
  return {
    active: new Set(
      listed.sessions
        .filter((session) => nativeSessionSearchState(session.state) === 'active')
        .map((session) => `${session.executionNodeId}/${session.id}`),
    ),
    unavailableNodes: (listed.unavailableExecutionNodes ?? []).map((node) => node.executionNodeId),
  };
}

export async function searchNativeSessions(
  value: unknown,
  principal: Principal,
  emit: Emit,
): Promise<NativeSessionSearchResult> {
  const started = performance.now();
  authorizeNativeCaller(principal);
  const search = normalizeNativeSessionSearchParams(value);
  if (!search.ok) throw new GatewayMethodError('INVALID_PARAMS', search.error);
  const { index } = sessionLinks();
  if (!index)
    throw new GatewayMethodError(
      'NATIVE_SOURCE_UNAVAILABLE',
      'Session search needs node:sqlite, which this gateway runtime does not provide',
    );
  const scopes = searchScopes(principal, search.value.executionNodeId);
  const live = search.value.query.state
    ? await liveState(search.value.executionNodeId, principal, emit)
    : undefined;
  const result = searchSessionLinks(index, scopes, search.value, live);
  return { ...result, elapsedMs: Math.round((performance.now() - started) * 10) / 10 };
}
