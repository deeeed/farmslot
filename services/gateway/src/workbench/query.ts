// ADR-080 Part A: Principal scoping, facet counts, query matching, sorting, and cursor pagination.
import type {
  NormalizedWorkbenchListParams,
  WorkbenchFacet,
  WorkbenchFacetCounts,
  WorkbenchListResult,
  WorkbenchRecord,
  WorkbenchSearchQuery,
} from '@farmslot/protocol';

import type { WorkbenchProjectedItem, WorkbenchProjectionSnapshot } from './types.js';

interface EncodedCursor {
  r: string;
  o: number;
}

function encodeCursor(revision: string, offset: number): string {
  return Buffer.from(JSON.stringify({ r: revision, o: offset }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): EncodedCursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      r?: unknown;
      o?: unknown;
    };
    if (
      typeof parsed.r === 'string' &&
      parsed.r.length > 0 &&
      typeof parsed.o === 'number' &&
      Number.isInteger(parsed.o) &&
      parsed.o >= 0
    ) {
      return { r: parsed.r, o: parsed.o };
    }
    return null;
  } catch {
    return null;
  }
}

function hasAttention(record: WorkbenchRecord): boolean {
  return Boolean(record.attention.direct) || record.attention.descendantCount > 0;
}

function attentionRank(record: WorkbenchRecord): number {
  if (record.attention.direct) return 2;
  if (record.attention.descendantCount > 0) return 1;
  return 0;
}

function compareItems(left: WorkbenchProjectedItem, right: WorkbenchProjectedItem): number {
  const rankDiff = attentionRank(right.record) - attentionRank(left.record);
  if (rankDiff !== 0) return rankDiff;
  const timeDiff = right.record.updatedAt.localeCompare(left.record.updatedAt);
  if (timeDiff !== 0) return timeDiff;
  return left.record.key.localeCompare(right.record.key);
}

/**
 * Principal scoping runs BEFORE pagination and counts (ADR-080 A5.3).
 * Foreign entities with no leases are excluded completely; foreign entities holding/waiting on a
 * visible lease remain redacted (`foreignRedacted: true`) so contention is visible without leaks.
 */
function principalScopedItems(items: readonly WorkbenchProjectedItem[]): WorkbenchProjectedItem[] {
  return items.filter((item) => !item.record.foreignRedacted || item.record.leases.length > 0);
}

function matchesKindQuery(
  record: WorkbenchRecord,
  kind: NonNullable<WorkbenchSearchQuery['kind']>,
): boolean {
  if (kind === 'run') return record.ref.entity === 'run';
  if (kind === 'native' || kind === 'chat') return record.ref.entity === 'native';
  if (kind === 'terminal') return record.ref.entity === 'terminal';
  return record.archetype === kind;
}

function matchesLeaseQuery(item: WorkbenchProjectedItem, leaseFilter: string): boolean {
  if (leaseFilter === 'any') return item.searchMeta.claimIds.length > 0;
  if (leaseFilter === 'holder' || leaseFilter === 'waiter') {
    return item.searchMeta.leaseRoles.includes(leaseFilter);
  }
  return item.searchMeta.claimIds.some((id) => id.toLowerCase().includes(leaseFilter));
}

function matchesPrQuery(
  item: WorkbenchProjectedItem,
  pr: NonNullable<WorkbenchSearchQuery['pr']>,
): boolean {
  return item.searchMeta.prs.some(
    (entry) =>
      entry.number === pr.number &&
      (!pr.host || entry.host === pr.host) &&
      (!pr.repo || entry.repo === pr.repo),
  );
}

function matchesTextTokens(item: WorkbenchProjectedItem, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const { record, searchMeta } = item;
  const haystack = [
    record.title,
    record.key,
    searchMeta.project,
    searchMeta.repo,
    searchMeta.branch,
    searchMeta.laneLabel,
    searchMeta.openingPrompt,
    ...searchMeta.tickets,
    ...searchMeta.runIds,
    ...searchMeta.claimIds,
    ...searchMeta.prs.map((pr) => `${pr.repo}#${pr.number}`),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return tokens.every((token) => haystack.includes(token.toLowerCase()));
}

function matchesQuery(
  item: WorkbenchProjectedItem,
  query: WorkbenchSearchQuery | undefined,
): boolean {
  if (!query) return true;
  const { record, searchMeta } = item;
  if (query.kind && !matchesKindQuery(record, query.kind)) return false;
  if (query.lease && !matchesLeaseQuery(item, query.lease)) return false;
  if (query.state && searchMeta.stateBucket !== query.state) return false;
  if (query.repo) {
    const repoHit =
      searchMeta.repo === query.repo || searchMeta.prs.some((pr) => pr.repo === query.repo);
    if (!repoHit) return false;
  }
  if (query.pr && !matchesPrQuery(item, query.pr)) return false;
  if (query.ticket) {
    const ticketHit = searchMeta.tickets.some((ticket) =>
      query.ticket!.includes(':')
        ? ticket === query.ticket
        : ticket === query.ticket || ticket.endsWith(`:${query.ticket}`),
    );
    if (!ticketHit) return false;
  }
  if (query.branch && searchMeta.branch?.toLowerCase() !== query.branch.toLowerCase()) return false;
  if (query.run && !searchMeta.runIds.includes(query.run)) return false;
  if (query.artifact && !searchMeta.dropIds.includes(query.artifact)) return false;
  if (query.parent && !searchMeta.parentSessionId?.startsWith(query.parent)) return false;
  return matchesTextTokens(item, query.text);
}

function matchesFacet(record: WorkbenchRecord, facet: WorkbenchFacet): boolean {
  switch (facet) {
    case 'all':
      // Per ADR-080 A3: terminal entities are visible only under the Tmux facet (or kind=terminal).
      return record.ref.entity !== 'terminal';
    case 'needs-you':
      return record.ref.entity !== 'terminal' && hasAttention(record);
    case 'runs':
      return record.ref.entity === 'run';
    case 'chats':
      return record.ref.entity === 'native';
    case 'tmux':
      return record.ref.entity === 'terminal';
    case 'holding-device':
      return record.leases.length > 0;
  }
}

function computeFacetCounts(items: readonly WorkbenchProjectedItem[]): WorkbenchFacetCounts {
  const counts: WorkbenchFacetCounts = {
    all: 0,
    'needs-you': 0,
    runs: 0,
    chats: 0,
    tmux: 0,
    'holding-device': 0,
  };
  for (const { record } of items) {
    if (record.ref.entity === 'terminal') {
      counts.tmux += 1;
      continue;
    }
    counts.all += 1;
    if (hasAttention(record)) counts['needs-you'] += 1;
    if (record.ref.entity === 'run') counts.runs += 1;
    if (record.ref.entity === 'native') counts.chats += 1;
    if (record.leases.length > 0) counts['holding-device'] += 1;
  }
  return counts;
}

export function queryWorkbenchProjection(
  snapshot: WorkbenchProjectionSnapshot,
  params: NormalizedWorkbenchListParams,
): WorkbenchListResult | { invalidCursor: true } {
  let offset = 0;
  if (params.cursor) {
    const decoded = decodeCursor(params.cursor);
    if (!decoded) return { invalidCursor: true };
    if (decoded.r !== snapshot.revision) {
      return { stale: true, revision: snapshot.revision };
    }
    offset = decoded.o;
  }

  // Principal scoping happens before facet counts and pagination.
  const scoped = principalScopedItems(snapshot.items);
  const queryMatched = scoped.filter((item) => matchesQuery(item, params.query));
  const counts = computeFacetCounts(queryMatched);

  const explicitTerminalRequest =
    params.kind === 'terminal' ||
    params.query?.kind === 'terminal' ||
    params.facets.includes('tmux');
  const activeFacets: WorkbenchFacet[] =
    params.facets.length > 0 ? params.facets : explicitTerminalRequest ? [] : ['all'];

  const filtered = queryMatched.filter(({ record }) => {
    if (params.kind && record.ref.entity !== params.kind) return false;
    return activeFacets.every((facet) => matchesFacet(record, facet));
  });

  filtered.sort(compareItems);

  const page = filtered.slice(offset, offset + params.limit);
  const nextOffset = offset + page.length;
  return {
    stale: false,
    revision: snapshot.revision,
    rows: page.map((item) => item.record),
    ...(nextOffset < filtered.length
      ? { nextCursor: encodeCursor(snapshot.revision, nextOffset) }
      : {}),
    total: filtered.length,
    counts,
    generatedAt: new Date().toISOString(),
  };
}
