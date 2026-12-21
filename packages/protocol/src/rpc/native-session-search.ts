// ADR-079 section 3: `native.session.search` contracts and the pure free-text plus qualifier parser.
import type { NativeSessionInfo } from './native-session.js';

/** `active` is a live session; `closed` is one that closed, failed, or is no longer listed. */
export type NativeSessionSearchState = 'active' | 'closed';

export interface NativeSessionSearchParams {
  /**
   * Free text plus `repo:` `pr:` `ticket:` `branch:` `run:` `artifact:` `parent:` `prompt:`
   * `state:`. Free text matches title, lane label, branch, and link labels; only `prompt:` reads
   * the opening prompt. Title and lane-label matches come first.
   */
  query: string;
  /** Omitted searches every node the caller owns sessions on. */
  executionNodeId?: string;
  /** 1..100, default 20. */
  limit?: number;
}

export type NativeSessionSearchMatchReason =
  | 'title'
  | 'laneLabel'
  | 'branch'
  | 'link'
  | 'text'
  | NativeSessionSearchQualifier;

export interface NativeSessionSearchHit {
  sessionId: string;
  executionNodeId: string;
  title?: string;
  laneLabel?: string;
  parentSessionId?: string;
  project?: string;
  repo?: string;
  /** Bounded preview of linked PR repos other than the primary repo. */
  secondaryRepos?: string[];
  /** Exact secondary repo count when `secondaryRepos` is truncated. */
  secondaryRepoCount?: number;
  branch?: string;
  /**
   * The last state the gateway observed on a launch, list, read, or close of this session. Absent
   * when never observed. Search itself never asks a host, so it never touches a journal.
   */
  state?: NativeSessionSearchState;
  updatedAt: string;
  matchReasons: NativeSessionSearchMatchReason[];
}

export interface NativeSessionSearchResult {
  hits: NativeSessionSearchHit[];
  /** More hits matched than `limit` returned. */
  truncated: boolean;
  /** `like` on SQLite builds without FTS5. */
  engine: 'fts5' | 'like';
  elapsedMs: number;
}

export const NATIVE_SESSION_SEARCH_QUALIFIERS = [
  'repo',
  'pr',
  'ticket',
  'branch',
  'run',
  'artifact',
  'parent',
  'prompt',
  'state',
] as const;
export type NativeSessionSearchQualifier = (typeof NATIVE_SESSION_SEARCH_QUALIFIERS)[number];

export const NATIVE_SESSION_SEARCH_LIMIT = { default: 20, max: 100 } as const;
const QUERY_MAX = 500;
const VALUE_MAX = 200;

/** Parsed query: values are normalized to the canonical link identities the index stores. */
export interface NativeSessionSearchQuery {
  text: string[];
  repo?: string;
  /** A PR URL keeps its host; `owner/name#n` and `#n` match on any host. */
  pr?: { host?: string; repo?: string; number: number };
  /** `tracker:KEY` when a tracker was given, otherwise the uppercase key alone. */
  ticket?: string;
  branch?: string;
  run?: string;
  artifact?: string;
  /** Lowercase session id or id prefix (at least 4 characters). */
  parent?: string;
  /** Words that must all appear in the opening-prompt snippet. */
  prompt?: string;
  state?: NativeSessionSearchState;
}

export interface NormalizedNativeSessionSearch {
  query: NativeSessionSearchQuery;
  executionNodeId?: string;
  limit: number;
}

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

// A detected repo without an origin remote is the checkout name; nested hosts keep their groups.
const REPO_RE = /^[\p{L}\p{N}_. -]+(?:\/[\p{L}\p{N}_. -]+)*$/u;
const PR_URL_RE =
  /^https:\/\/([A-Za-z0-9.-]+)\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d{1,9})\/?$/;
const PR_SHORT_RE = /^(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#|#)?(\d{1,9})$/;
const TICKET_RE = /^(?:([A-Za-z0-9][A-Za-z0-9._-]{0,63}):)?([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;
const PARENT_RE = /^[0-9a-f-]{4,36}$/;
const TOKEN_RE = /([A-Za-z]+):("[^"]*"|\S*)|"([^"]*)"|(\S+)/g;

/**
 * The bucket `state:` matches and every session list splits on: what Show closed hides is exactly
 * what `state:closed` finds, failed sessions included. An unlisted session is `closed`.
 */
export function nativeSessionSearchState(
  state: NativeSessionInfo['state'] | undefined,
): NativeSessionSearchState {
  return state === undefined || state === 'closed' || state === 'failed' ? 'closed' : 'active';
}

/**
 * Case and Latin accents folded the way FTS5 indexes text, so every engine and client compare alike.
 * Marks on other scripts stay: they tell words apart, as in Japanese `パス` (path) and `バス` (bus).
 * FTS5 also keeps Latin letters with two marks, such as `ế`; folding those here only adds matches.
 */
export function foldSessionSearchText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .normalize('NFC')
    .toLowerCase();
}

/**
 * How well a session's name matches folded `terms`: exact title, title prefix, title, title plus
 * lane label, then any other field. The gateway ranks with this before its limit, and clients
 * order the merged list with it, so both put the same session first.
 */
export function sessionSearchTier(
  title: string | undefined,
  laneLabel: string | undefined,
  terms: readonly string[],
): number {
  if (!terms.length) return 0;
  const name = foldSessionSearchText(title ?? '').trim();
  const phrase = terms.join(' ');
  if (name === phrase) return 0;
  if (name.startsWith(phrase)) return 1;
  if (terms.every((term) => name.includes(term))) return 2;
  const named = `${name} ${foldSessionSearchText(laneLabel ?? '')}`;
  return terms.every((term) => named.includes(term)) ? 3 : 4;
}

function unquote(value: string): string {
  return value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
}

function qualifier(
  query: NativeSessionSearchQuery,
  key: NativeSessionSearchQualifier,
  raw: string,
): string | undefined {
  const value = unquote(raw).trim();
  if (!value) return `${key}: needs a value`;
  if (value.length > VALUE_MAX) return `${key}: is longer than ${VALUE_MAX} characters`;
  if (query[key] !== undefined) return `${key}: may appear only once`;
  if (key === 'repo') {
    if (!REPO_RE.test(value)) return 'repo: must be name or owner/name';
    query.repo = value.toLowerCase();
  } else if (key === 'pr') {
    const url = PR_URL_RE.exec(value);
    const short = url ? null : PR_SHORT_RE.exec(value);
    const number = Number(url?.[3] ?? short?.[2]);
    if (!(number > 0)) return 'pr: must be a number, owner/name#number, or PR URL';
    const repo = url?.[2] ?? short?.[1];
    query.pr = {
      ...(url?.[1] ? { host: url[1].toLowerCase() } : {}),
      ...(repo ? { repo: repo.toLowerCase() } : {}),
      number,
    };
  } else if (key === 'ticket') {
    const match = TICKET_RE.exec(value);
    if (!match) return 'ticket: must be a tracker key such as ABC-123 or jira:ABC-123';
    const ticketKey = (match[2] ?? '').toUpperCase();
    query.ticket = match[1] ? `${match[1].toLowerCase()}:${ticketKey}` : ticketKey;
  } else if (key === 'parent') {
    if (!PARENT_RE.test(value.toLowerCase())) return 'parent: must be a session id or id prefix';
    query.parent = value.toLowerCase();
  } else if (key === 'prompt') {
    if (!/[\p{L}\p{N}]/u.test(value)) return 'prompt: needs a word';
    query.prompt = value;
  } else if (key === 'state') {
    if (value !== 'active' && value !== 'closed') return 'state: must be active or closed';
    query.state = value;
  } else query[key] = value;
  return undefined;
}

/** Splits free text from known qualifiers; an unknown `word:` stays free text. */
export function parseNativeSessionSearchQuery(raw: string): Result<NativeSessionSearchQuery> {
  if (raw.length > QUERY_MAX)
    return { ok: false, error: `query is longer than ${QUERY_MAX} characters` };
  const query: NativeSessionSearchQuery = { text: [] };
  for (const match of raw.matchAll(TOKEN_RE)) {
    const [whole, key, value, quoted, bare] = match;
    const known = NATIVE_SESSION_SEARCH_QUALIFIERS.find((name) => name === key?.toLowerCase());
    if (known && value !== undefined) {
      const error = qualifier(query, known, value);
      if (error) return { ok: false, error };
      continue;
    }
    const text = (quoted ?? bare ?? whole).trim();
    if (text) query.text.push(text);
  }
  return { ok: true, value: query };
}

export function normalizeNativeSessionSearchParams(
  value: unknown,
): Result<NormalizedNativeSessionSearch> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { ok: false, error: 'Expected native session search parameters' };
  const params = value as Record<string, unknown>;
  const unknown = Object.keys(params).find(
    (key) => !['query', 'executionNodeId', 'limit'].includes(key),
  );
  if (unknown) return { ok: false, error: `Unknown parameter ${unknown}` };
  if (typeof params.query !== 'string') return { ok: false, error: 'query must be a string' };
  if (params.executionNodeId !== undefined && typeof params.executionNodeId !== 'string')
    return { ok: false, error: 'executionNodeId must be a string' };
  // Only an omitted limit takes the default; null or NaN from a bad client is an error.
  const limit = params.limit === undefined ? NATIVE_SESSION_SEARCH_LIMIT.default : params.limit;
  if (
    typeof limit !== 'number' ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > NATIVE_SESSION_SEARCH_LIMIT.max
  )
    return {
      ok: false,
      error: `limit must be an integer from 1 to ${NATIVE_SESSION_SEARCH_LIMIT.max}`,
    };
  const query = parseNativeSessionSearchQuery(params.query);
  if (!query.ok) return query;
  return {
    ok: true,
    value: {
      query: query.value,
      limit,
      ...(params.executionNodeId !== undefined ? { executionNodeId: params.executionNodeId } : {}),
    },
  };
}
