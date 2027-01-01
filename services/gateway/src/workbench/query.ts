// ADR-080 Part A: Principal scoping, facet counts, query matching, sorting, and cursor pagination.
import {
  matchesWorkbenchQuery,
  type NormalizedWorkbenchListParams,
  WORKBENCH_FACETS,
  type WorkbenchFacet,
  type WorkbenchFacetCounts,
  type WorkbenchListResult,
  type WorkbenchRecord,
  type WorkbenchSearchQuery,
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

/** Whether the operator looks for something. A bare `state:`, which clients add, is browsing. */
function hasUserSearchFilter(query: WorkbenchSearchQuery | undefined): boolean {
  if (!query) return false;
  const { state: _state, text, ...qualifiers } = query;
  return text.length > 0 || Object.values(qualifiers).some((value) => value !== undefined);
}

function matchesFacet(
  { idleShell, record }: WorkbenchProjectedItem,
  facet: WorkbenchFacet,
  searching: boolean,
): boolean {
  switch (facet) {
    case 'all':
      // ADR-080 A3: idle shell prompts would bury the work when browsing; a search finds them too.
      return searching || !idleShell;
    case 'needs-you':
      return hasAttention(record);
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

function computeFacetCounts(
  items: readonly WorkbenchProjectedItem[],
  searching: boolean,
): WorkbenchFacetCounts {
  const counts: WorkbenchFacetCounts = {
    all: 0,
    'needs-you': 0,
    runs: 0,
    chats: 0,
    tmux: 0,
    'holding-device': 0,
  };
  for (const item of items)
    for (const facet of WORKBENCH_FACETS)
      if (matchesFacet(item, facet, searching)) counts[facet] += 1;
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
  const queryMatched = scoped.filter((item) =>
    matchesWorkbenchQuery(item.record, item.searchMeta, params.query),
  );
  const searching = hasUserSearchFilter(params.query);
  const counts = computeFacetCounts(queryMatched, searching);

  const explicitTerminalRequest =
    params.kind === 'terminal' ||
    params.query?.kind === 'terminal' ||
    params.facets.includes('tmux');
  const activeFacets: WorkbenchFacet[] =
    params.facets.length > 0 ? params.facets : explicitTerminalRequest ? [] : ['all'];

  const filtered = queryMatched.filter((item) => {
    if (params.kind && item.record.ref.entity !== params.kind) return false;
    return activeFacets.every((facet) => matchesFacet(item, facet, searching));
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
