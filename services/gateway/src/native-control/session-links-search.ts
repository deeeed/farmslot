// ADR-079 section 3: `native.session.search` over the derived session-links index only. Every
// clause reads `sessions_meta`, the link tables, or FTS5. Search never calls a native host, so it
// can neither open nor append a `.journal` file.
import { performance } from 'node:perf_hooks';
import type { SQLInputValue } from 'node:sqlite';

import {
  boundSecondaryRepos,
  foldSessionSearchText,
  type NativeSessionSearchHit,
  type NativeSessionSearchMatchReason,
  type NativeSessionSearchResult,
  type NormalizedNativeSessionSearch,
  normalizeNativeSessionSearchParams,
  parseGitHubPrWorkLinkFromUrl,
  type Principal,
  resolveNativeSessionRepos,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { authorizeNativeCaller } from '../methods/native-session.js';
import {
  assertStandaloneAdmin,
  isStandaloneAdmin,
  nativeRouteOwner,
  standaloneWaitTargets,
} from '../security/native-standalone.js';

import { sessionLinks } from './session-links.js';
import type { SessionLinksIndex } from './session-links-store.js';

/** One owned `(node, owner)` pair; an omitted node means every node of that owner. */
export interface SessionSearchScope {
  executionNodeId?: string;
  owner: string;
}

const LINK_TABLES = {
  prs: 'session_prs',
  tickets: 'session_tickets',
  runs: 'session_runs',
  drops: 'session_drops',
} as const;
/** Default free text reads metadata only; the opening prompt is opt-in through `prompt:`. */
const TEXT_FIELDS = [
  ['title', 'title'],
  ['lane_label', 'laneLabel'],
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

function addQualifiers(clauses: Clauses, { query }: NormalizedNativeSessionSearch): void {
  if (query.repo)
    clauses.add(
      `(lower(coalesce(m.repo, m.project)) = :repo OR EXISTS (SELECT 1 FROM ${LINK_TABLES.prs} l WHERE l.meta_id = m.id AND substr(l.link_key, instr(l.link_key, '/') + 1) LIKE :repoPr ESCAPE '\\'))`,
      { repo: query.repo, repoPr: `${like(query.repo)}#%` },
    );
  // A PR URL names one host; shorthand matches the same repo and number on any host.
  if (query.pr?.host && query.pr.repo)
    clauses.add(linked(LINK_TABLES.prs, '= :pr'), {
      pr: `${query.pr.host}/${query.pr.repo}#${query.pr.number}`,
    });
  else if (query.pr)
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
  // The last state the gateway observed; a session never observed matches neither bucket.
  if (query.state) clauses.add('m.state = :state', { state: query.state });
}

const words = (texts: readonly string[]) => texts.filter((token) => /[\p{L}\p{N}]/u.test(token));
const promptWords = (query: NormalizedNativeSessionSearch['query']) =>
  words(query.prompt?.split(/\s+/) ?? []);

const ftsTerms = (columns: string, tokens: readonly string[]) =>
  `({${columns}} : (${tokens.map((token) => `"${token.replaceAll('"', '""')}"*`).join(' ')}))`;

/**
 * FTS5 prefix terms, or the same fields scanned with LIKE on SQLite without FTS5. LIKE also matches
 * inside a word, so `flight` finds `preflight` only there.
 */
function addText(
  clauses: Clauses,
  tokens: readonly string[],
  prompt: readonly string[],
  fts: boolean,
): void {
  if (!tokens.length && !prompt.length) return;
  if (fts) {
    const match = [
      ...(tokens.length ? [ftsTerms('title lane_label branch link_labels', tokens)] : []),
      ...(prompt.length ? [ftsTerms('opening_prompt_snippet', prompt)] : []),
    ].join(' AND ');
    clauses.add('sessions_fts MATCH :match', { match });
    return;
  }
  tokens.forEach((token, i) => {
    const field = TEXT_FIELDS.map(
      ([column]) => `session_fold(m.${column}) LIKE :t${i} ESCAPE '\\'`,
    );
    const links = Object.values(LINK_TABLES).map((table) =>
      linked(table, `LIKE :t${i} ESCAPE '\\'`),
    );
    clauses.add(`(${[...field, ...links].join(' OR ')})`, {
      [`t${i}`]: `%${like(foldSessionSearchText(token))}%`,
    });
  });
  prompt.forEach((token, i) =>
    clauses.add(`session_fold(m.opening_prompt_snippet) LIKE :p${i} ESCAPE '\\'`, {
      [`p${i}`]: `%${like(foldSessionSearchText(token))}%`,
    }),
  );
}

function reasons(
  row: Record<string, unknown>,
  { query }: NormalizedNativeSessionSearch,
  tokens: readonly string[],
): NativeSessionSearchMatchReason[] {
  const found: NativeSessionSearchMatchReason[] = [];
  const lowered = tokens.map(foldSessionSearchText);
  const hit = (value: unknown) =>
    typeof value === 'string' &&
    lowered.some((token) => foldSessionSearchText(value).includes(token));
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
    'prompt',
    'state',
  ] as const)
    if (query[key] !== undefined) found.push(key);
  return found;
}

const optional = (key: string, value: unknown) =>
  typeof value === 'string' && value ? { [key]: value } : {};

function prRepoFromIndexEntry(linkKey: unknown, url: unknown): string | undefined {
  if (typeof linkKey !== 'string') return undefined;
  const slash = linkKey.indexOf('/');
  const hash = linkKey.lastIndexOf('#');
  if (slash < 0 || hash <= slash + 1) return undefined;
  const fromKey = linkKey.slice(slash + 1, hash);
  if (typeof url === 'string') {
    const fromUrl = parseGitHubPrWorkLinkFromUrl(url)?.repo;
    if (fromUrl && fromUrl.toLowerCase() === fromKey.toLowerCase()) return fromUrl;
  }
  return fromKey;
}

function rowSecondaryRepos(row: Record<string, unknown>): {
  secondaryRepos: string[];
  secondaryRepoCount?: number;
} {
  if (typeof row.prs_entries !== 'string' || !row.prs_entries) return { secondaryRepos: [] };
  let entries: unknown;
  try {
    entries = JSON.parse(row.prs_entries);
  } catch {
    return { secondaryRepos: [] };
  }
  if (!Array.isArray(entries)) return { secondaryRepos: [] };
  const prs: Array<{ repo: string }> = [];
  for (const entry of entries) {
    if (!Array.isArray(entry)) continue;
    const repo = prRepoFromIndexEntry(entry[0], entry[1]);
    if (repo) prs.push({ repo });
  }
  const { secondaryRepos } = resolveNativeSessionRepos({
    repo: typeof row.repo === 'string' ? row.repo : undefined,
    project: typeof row.project === 'string' ? row.project : undefined,
    prs,
  });
  return boundSecondaryRepos(secondaryRepos);
}

/**
 * Runs one search inside the caller's ADR-051 scope. Scope rows are filtered in the same WHERE as
 * the match, so a foreign session never reaches ranking or the limit.
 */
export function searchSessionLinks(
  index: SessionLinksIndex,
  scopes: readonly SessionSearchScope[],
  search: NormalizedNativeSessionSearch,
): Omit<NativeSessionSearchResult, 'elapsedMs'> {
  const tokens = words(search.query.text);
  const prompt = promptWords(search.query);
  const fts = index.ftsEnabled && tokens.length + prompt.length > 0;
  const clauses = new Clauses();
  clauses.add(
    `EXISTS (SELECT 1 FROM json_each(:scope) s
      WHERE json_extract(s.value, '$[1]') = m.owner_principal_id
        AND coalesce(json_extract(s.value, '$[0]'), m.execution_node_id) = m.execution_node_id)`,
    { scope: JSON.stringify(scopes.map((scope) => [scope.executionNodeId ?? null, scope.owner])) },
  );
  addText(clauses, tokens, prompt, index.ftsEnabled);
  addQualifiers(clauses, search);
  const keys = Object.entries(LINK_TABLES).map(
    ([kind, table]) =>
      `(SELECT group_concat(link_key, ' ') FROM ${table} WHERE meta_id = m.id) AS ${kind}_keys`,
  );
  const prEntriesSql =
    '(SELECT json_group_array(json_array(link_key, url)) FROM (SELECT link_key, url FROM session_prs WHERE meta_id = m.id ORDER BY rowid)) AS prs_entries';
  const rows = index.select(
    `SELECT m.execution_node_id, m.session_id, m.title, m.lane_label, m.parent_session_id,
        m.project, m.repo, m.branch, m.state, m.updated_at, ${keys.join(', ')}, ${prEntriesSql}
      FROM sessions_meta m ${fts ? 'JOIN sessions_fts f ON f.rowid = m.id' : ''}
      WHERE ${clauses.where.join(' AND ')}
      ORDER BY session_search_tier(m.title, m.lane_label, :terms), ${fts ? 'f.rank, ' : ''}m.updated_at DESC, m.id
      LIMIT :limit`,
    {
      ...clauses.params,
      terms: JSON.stringify(tokens.map(foldSessionSearchText)),
      limit: search.limit + 1,
    },
  );
  const hits = rows.slice(0, search.limit).map((row): NativeSessionSearchHit => {
    const executionNodeId = String(row.execution_node_id);
    const sessionId = String(row.session_id);
    const { secondaryRepos, secondaryRepoCount } = rowSecondaryRepos(row);
    return {
      sessionId,
      executionNodeId,
      ...optional('title', row.title),
      ...optional('laneLabel', row.lane_label),
      ...optional('parentSessionId', row.parent_session_id),
      ...optional('project', row.project),
      ...optional('repo', row.repo),
      ...(secondaryRepos.length ? { secondaryRepos } : {}),
      ...(secondaryRepoCount ? { secondaryRepoCount } : {}),
      ...optional('branch', row.branch),
      ...(row.state === 'active' || row.state === 'closed' ? { state: row.state } : {}),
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

/**
 * The caller's owned scopes. An admin's unqualified search covers every standalone target, connected
 * or not, and only under an original (generation zero) owner: a retired id or a replacement
 * identity reusing it never scopes the retained rows of the identity before it.
 */
function searchScopes(principal: Principal, executionNodeId?: string): SessionSearchScope[] {
  if (executionNodeId !== undefined)
    return [{ executionNodeId, owner: nativeRouteOwner(principal, executionNodeId) }];
  if (!isStandaloneAdmin(principal)) return [{ owner: nativeRouteOwner(principal, 'local') }];
  assertStandaloneAdmin(principal);
  return [...standaloneWaitTargets(undefined, principal.id)].map(([node, { owner }]) => ({
    executionNodeId: node,
    owner,
  }));
}

export function searchNativeSessions(
  value: unknown,
  principal: Principal,
): NativeSessionSearchResult {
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
  const result = searchSessionLinks(index, scopes, search.value);
  return { ...result, elapsedMs: Math.round((performance.now() - started) * 10) / 10 };
}
