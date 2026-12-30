// O(1) cached repo/PR projection helpers for immutable SessionLinksRecord objects.
import {
  boundSecondaryRepos,
  NATIVE_SESSION_LINK_CAPS,
  NATIVE_SESSION_SECONDARY_REPOS_PREVIEW_CAP,
  type NativeSessionLinksState,
  type NativeSessionPrLink,
  type NativeSessionWorkLinks,
  resolveNativeSessionRepos,
} from '@farmslot/protocol';

import { dropRanks } from '../methods/clip.js';

import { visibleSessionPrs } from './session-prs.js';

type RecordLike = {
  ownerPrincipalId?: string;
  workLinks: NativeSessionWorkLinks;
  autoOverflow?: {
    prs?: readonly NativeSessionPrLink[];
    dropIds?: readonly string[];
  };
};

interface CachedRecordRepoSummary {
  prCount: number;
  uniquePrRepoCount: number;
  previewPrRepos: string[];
  prRepoKeys: Set<string>;
}

const repoSummaryCache = new WeakMap<RecordLike, CachedRecordRepoSummary>();

function recordPrRepoSummary(record: RecordLike): CachedRecordRepoSummary {
  const cached = repoSummaryCache.get(record);
  if (cached) return cached;
  const overflowPrs = record.autoOverflow?.prs ?? [];
  const prRepoKeys = new Set<string>();
  const previewPrRepos: string[] = [];
  const previewLimit = NATIVE_SESSION_SECONDARY_REPOS_PREVIEW_CAP + 1;
  for (const pr of [...record.workLinks.prs, ...overflowPrs]) {
    const repo = pr.repo.trim();
    if (!repo) continue;
    const key = repo.toLowerCase();
    if (prRepoKeys.has(key)) continue;
    prRepoKeys.add(key);
    if (previewPrRepos.length < previewLimit) previewPrRepos.push(repo);
  }
  const summary: CachedRecordRepoSummary = {
    prCount: record.workLinks.prs.length + overflowPrs.length,
    uniquePrRepoCount: prRepoKeys.size,
    previewPrRepos,
    prRepoKeys,
  };
  repoSummaryCache.set(record, summary);
  return summary;
}

/** At most 2 distinct PR repo hints from the cached summary (sufficient for sole-PR derivation). */
export function recordSolePrRepoHints(
  record: RecordLike | undefined,
): Array<{ repo: string }> | undefined {
  if (!record) return undefined;
  const preview = recordPrRepoSummary(record).previewPrRepos;
  return preview.length > 0 ? preview.slice(0, 2).map((repo) => ({ repo })) : undefined;
}

/** O(1) bounded secondary-repo preview + exact counts for list and workbench rows. */
export function projectRecordRepos(
  record: RecordLike | undefined,
  workLinks: NativeSessionWorkLinks | undefined,
): {
  secondaryRepos: string[];
  secondaryRepoCount?: number;
  prCount: number;
} {
  if (!record) {
    const { secondaryRepos } = resolveNativeSessionRepos(workLinks);
    return {
      ...boundSecondaryRepos(secondaryRepos),
      prCount: workLinks?.prs.length ?? 0,
    };
  }
  const summary = recordPrRepoSummary(record);
  const primaryKey = (workLinks?.repo ?? workLinks?.project)?.trim().toLowerCase() || undefined;
  const primaryInPrs = primaryKey ? summary.prRepoKeys.has(primaryKey) : false;
  const totalSecondary = summary.uniquePrRepoCount - (primaryInPrs ? 1 : 0);
  const preview = summary.previewPrRepos
    .filter((repo) => repo.toLowerCase() !== primaryKey)
    .slice(0, NATIVE_SESSION_SECONDARY_REPOS_PREVIEW_CAP);
  return {
    secondaryRepos: preview,
    ...(totalSecondary > preview.length ? { secondaryRepoCount: totalSecondary } : {}),
    prCount: summary.prCount,
  };
}

const visibleDropsCache = new WeakMap<
  RecordLike,
  { ranks: ReadonlyMap<string, number>; workLinks: NativeSessionWorkLinks }
>();

function currentDropRanks(): ReadonlyMap<string, number> | undefined {
  try {
    return dropRanks();
  } catch (error) {
    // An unreadable drop index fails drop calls on its own; sessions still list their stored links.
    console.warn(`[session-links] drop index unavailable: ${String(error)}`);
    return undefined;
  }
}

/**
 * Work links whose capped `dropIds` hold the newest drops the gateway still stores, then the latest
 * attached of the evicted ones. The record keeps every link, listed and parked, so search and
 * dismissal see them all. Oldest first, like the stored list. Computed once per record and drop list.
 */
function withVisibleDrops(record: RecordLike): NativeSessionWorkLinks {
  const { workLinks } = record;
  const parked = record.autoOverflow?.dropIds;
  const ranks = parked?.length ? currentDropRanks() : undefined;
  if (!parked || !ranks) return workLinks;
  const cached = visibleDropsCache.get(record);
  if (cached?.ranks === ranks) return cached.workLinks;
  const attached = [...workLinks.dropIds, ...parked];
  const rank = (id: string) => ranks.get(id) ?? Infinity;
  const live = attached
    .filter((id) => ranks.has(id))
    .sort((a, b) => rank(b) - rank(a))
    .slice(-NATIVE_SESSION_LINK_CAPS.dropIds);
  const evicted = attached.filter((id) => !ranks.has(id));
  const room = NATIVE_SESSION_LINK_CAPS.dropIds - live.length;
  const dropIds = [...evicted.slice(Math.max(0, evicted.length - room)), ...live];
  const projected = { ...workLinks, dropIds };
  visibleDropsCache.set(record, { ranks, workLinks: projected });
  return projected;
}

/** What clients show of a record: its newest drops, and its PRs in pill order. */
export function withVisibleLinks(record: RecordLike): NativeSessionWorkLinks {
  const links = withVisibleDrops(record);
  return links.prs.length ? { ...links, prs: visibleSessionPrs(record) } : links;
}

const SCALAR_FIELDS = [
  'project',
  'repo',
  'branch',
  'familyId',
  'workGraphId',
  'workGraphNodeId',
] as const;

const LIST_FIELDS = ['prs', 'tickets', 'runIds', 'dropIds'] as const;

/**
 * O(1) change check for `mergeNativeSessionAutoLinks`: auto merges only fill unset scalars,
 * append to `workLinks` / `autoOverflow` lists, or mark a listed PR as opened by the session.
 */
export function autoLinksChanged(
  before: Pick<NativeSessionLinksState, 'workLinks' | 'autoOverflow'>,
  after: Pick<NativeSessionLinksState, 'workLinks' | 'autoOverflow'>,
): boolean {
  for (const key of SCALAR_FIELDS) {
    if (before.workLinks[key] !== after.workLinks[key]) return true;
  }
  for (const key of LIST_FIELDS) {
    if (before.workLinks[key].length !== after.workLinks[key].length) return true;
    if (before.autoOverflow[key].length !== after.autoOverflow[key].length) return true;
  }
  return (['workLinks', 'autoOverflow'] as const).some((list) =>
    before[list].prs.some(({ role }, at) => role !== after[list].prs[at]?.role),
  );
}
