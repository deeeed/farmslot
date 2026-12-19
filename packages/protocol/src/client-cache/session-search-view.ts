// ADR-079 section 3: one session search for every client. The same `sessionQuery` admits the same
// sessions, in the same order, with the same match cue in Command Center and Companion.
import type { NativeSessionInfo } from '../rpc/native-session.js';
import { nativeSessionTicketKey } from '../rpc/native-session-links.js';
import {
  type NativeSessionSearchMatchReason,
  type NativeSessionSearchQuery,
  type NativeSessionSearchResult,
  nativeSessionSearchState,
  parseNativeSessionSearchQuery,
} from '../rpc/native-session-search.js';

import { sessionControlPlaneKey } from './session-control-plane-view.js';

export type SessionSearchCandidate = Pick<NativeSessionInfo, 'id' | 'executionNodeId'> &
  Partial<
    Pick<
      NativeSessionInfo,
      'name' | 'cwd' | 'runner' | 'model' | 'observedModel' | 'state' | 'hierarchy' | 'workLinks'
    >
  >;

/** Transport aliases, so `farmslot chat` or `native` finds ordinary chat rows. */
const TRANSPORT_ALIASES = 'farmslot chat native';

type LabelledField = readonly [label: string, value: string];

/** Searchable fields besides the title, most telling first: a cue names the first that matched. */
function labelledFields(session: SessionSearchCandidate): LabelledField[] {
  const links = session.workLinks;
  const fields: Array<readonly [string, string | undefined]> = [
    ['lane', session.hierarchy?.laneLabel],
    ['branch', links?.branch],
    ...(links?.prs.map((pr) => ['PR', `${pr.repo}#${pr.number}`] as const) ?? []),
    ...(links?.tickets.map((ticket) => ['ticket', nativeSessionTicketKey(ticket)] as const) ?? []),
    ...(links?.runIds.map((id) => ['run', id] as const) ?? []),
    ...(links?.dropIds.map((id) => ['artifact', id] as const) ?? []),
    ['repo', links?.repo],
    ['folder', session.cwd],
    ['runner', session.runner],
    ['model', session.observedModel],
    ['model', session.model],
    ['node', session.executionNodeId],
    ['state', session.state],
    ['id', session.id],
  ];
  return fields.filter((field): field is LabelledField => Boolean(field[1]));
}

/**
 * The query to send to `native.session.search`. Hidden closed sessions are excluded at the source,
 * so they never use up the result limit. A typed `state:` always wins, and a query the grammar
 * rejects is sent as typed so its error names what the user wrote.
 */
export function sessionSearchRequest(raw: string, showClosed: boolean): string {
  const query = raw.trim();
  if (!query || showClosed) return query;
  const parsed = parseNativeSessionSearchQuery(query);
  return parsed.ok && !parsed.value.state ? `${query} state:active` : query;
}

interface SessionSearchAnswerHit {
  /** Position in the gateway's relevance order. */
  rank: number;
  matchReasons: readonly NativeSessionSearchMatchReason[];
}

/** A `native.session.search` answer, tied to the exact `sessionSearchRequest` that produced it. */
export interface SessionSearchAnswer {
  request: string;
  hits: ReadonlyMap<string, SessionSearchAnswerHit>;
}

export function sessionSearchAnswer(
  request: string,
  result: Pick<NativeSessionSearchResult, 'hits'>,
): SessionSearchAnswer {
  return {
    request,
    hits: new Map(
      result.hits.map(({ executionNodeId, sessionId, matchReasons }, rank) => [
        sessionControlPlaneKey(executionNodeId, sessionId),
        { rank, matchReasons },
      ]),
    ),
  };
}

/**
 * How well the metadata names the session: exact title, title prefix, title, title plus lane label,
 * then anything else. `session-links-search.ts` orders gateway hits by the same tiers.
 */
function relevanceTier(session: SessionSearchCandidate, terms: readonly string[]): number {
  if (!terms.length) return 0;
  const title = (session.name ?? '').trim().toLowerCase();
  const phrase = terms.join(' ');
  if (title === phrase) return 0;
  if (title.startsWith(phrase)) return 1;
  if (terms.every((term) => title.includes(term))) return 2;
  const named = `${title} ${session.hierarchy?.laneLabel?.toLowerCase() ?? ''}`;
  return terms.every((term) => named.includes(term)) ? 3 : 4;
}

/** The label and ending each typed link qualifier matches, such as `#12` for `pr:12`. */
function qualifierNeedles(query: NativeSessionSearchQuery): LabelledField[] {
  const needles: Array<readonly [string, string | undefined]> = [
    ['PR', query.pr && `${query.pr.repo ?? ''}#${query.pr.number}`],
    ['ticket', query.ticket],
    ['branch', query.branch],
    ['repo', query.repo],
    ['run', query.run],
    ['artifact', query.artifact],
  ];
  return needles.filter((needle): needle is LabelledField => Boolean(needle[1]));
}

const CUE_FIELD_MAX = 2;

/** Why a session matched when its title does not show it, such as `Matched branch feat/lead`. */
function matchCue(
  session: SessionSearchCandidate,
  terms: readonly string[],
  query: NativeSessionSearchQuery | undefined,
  hit: SessionSearchAnswerHit | undefined,
): string | undefined {
  const title = (session.name ?? '').toLowerCase();
  const fields = labelledFields(session);
  const found = new Set<string>();
  for (const [label, needle] of query ? qualifierNeedles(query) : []) {
    const field = fields.find(
      ([name, value]) => name === label && value.toLowerCase().endsWith(needle.toLowerCase()),
    );
    found.add(field ? field.join(' ') : `linked ${label}`);
  }
  if (query?.prompt) found.add('opening prompt');
  for (const term of terms) {
    if (title.includes(term)) continue;
    const field = fields.find(([, value]) => value.toLowerCase().includes(term));
    if (field) found.add(field.join(' '));
    // Links past the projected cap are searchable but absent from the session itself.
    else if (hit?.matchReasons.includes('link')) found.add('linked work');
  }
  return found.size ? `Matched ${[...found].slice(0, CUE_FIELD_MAX).join(' · ')}` : undefined;
}

export interface SessionSearchResults<T> {
  /** Best match first while `ranked`; otherwise the listed sessions in their own order. */
  sessions: T[];
  ranked: boolean;
  /** `sessionControlPlaneKey` to the reason a title alone does not explain. */
  cues: ReadonlyMap<string, string>;
}

/**
 * The sessions a list shows for `query`. Closed sessions appear only while `showClosed` is on or
 * the query itself says `state:closed`. An answer to any other request is ignored, so an older
 * query or a toggled `showClosed` never leaks its hits.
 */
export function searchSessions<T extends SessionSearchCandidate>(params: {
  active: readonly T[];
  closed: readonly T[];
  showClosed: boolean;
  query: string;
  answer: SessionSearchAnswer | null | undefined;
}): SessionSearchResults<T> {
  const { active, closed, showClosed, answer } = params;
  const raw = params.query.trim();
  const shown = showClosed ? [...active, ...closed] : [...active];
  if (!raw) return { sessions: shown, ranked: false, cues: new Map() };
  const parsed = parseNativeSessionSearchQuery(raw);
  const query = parsed.ok ? parsed.value : undefined;
  const pool = query?.state === 'closed' ? [...active, ...closed] : shown;
  const hits = answer?.request === sessionSearchRequest(raw, showClosed) ? answer.hits : undefined;
  const words = raw.toLowerCase().split(/\s+/);
  const terms = query ? query.text.map((term) => term.toLowerCase()) : words;
  const cues = new Map<string, string>();
  const matches = pool.flatMap((session) => {
    // The listed state is newer than the gateway's last observation, so it settles `state:`.
    if (query?.state && nativeSessionSearchState(session.state) !== query.state) return [];
    const key = sessionControlPlaneKey(session.executionNodeId, session.id);
    const hit = hits?.get(key);
    if (!hit) {
      const text = [TRANSPORT_ALIASES, session.name, ...labelledFields(session).map(([, v]) => v)]
        .join(' ')
        .toLowerCase();
      if (!words.every((word) => text.includes(word))) return [];
    }
    const cue = matchCue(session, terms, query, hit);
    if (cue) cues.set(key, cue);
    const name = `${(session.name ?? '').toLowerCase()}\u0000${key}`;
    return [{ session, tier: relevanceTier(session, terms), rank: hit?.rank ?? Infinity, name }];
  });
  matches.sort(
    (a, b) =>
      a.tier - b.tier ||
      (a.rank === b.rank ? 0 : a.rank - b.rank) ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  return { sessions: matches.map(({ session }) => session), ranked: true, cues };
}
