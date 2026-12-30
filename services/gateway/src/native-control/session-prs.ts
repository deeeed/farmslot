// The PRs of a chat session: which ones it opened, and the order their pills show in. Everything is
// read from its host's report and the gateway's cached PR list, so a list row costs no request.
import {
  githubPullUrl,
  NATIVE_SESSION_LINK_CAPS,
  type NativeSessionCreatedPr,
  type NativeSessionCwdGit,
  nativeSessionLinkIdentity,
  nativeSessionPrKey,
  type NativeSessionPrLink,
  type NativeSessionPrLinkInput,
  parseGitHubPrWorkLinkFromUrl,
  type PRStatus,
  sortNativeSessionPrs,
} from '@farmslot/protocol';

import { peekServedPRList, prListResourceKey } from '../methods/pr/list-cache.js';

interface PrFacts {
  /** Open PRs by repository and head branch. */
  openByBranch: ReadonlyMap<string, readonly PRStatus[]>;
  /** Keys of merged and closed PRs. */
  finished: ReadonlySet<string>;
}

const NO_FACTS: PrFacts = { openByBranch: new Map(), finished: new Set() };
const factsByList = new WeakMap<readonly PRStatus[], PrFacts>();
const branchKey = (repo: string, branch: string) => `${repo.toLowerCase()}\u0000${branch}`;
const prKey = ({ repo, pr }: PRStatus) =>
  nativeSessionPrKey({ host: 'github.com', repo, number: pr });

/** Indexed once per collected list, which is replaced as a whole. */
export function prFactsOf(prs: readonly PRStatus[]): PrFacts {
  const known = factsByList.get(prs);
  if (known) return known;
  const openByBranch = new Map<string, PRStatus[]>();
  const finished = new Set<string>();
  for (const pr of prs) {
    if (pr.prState !== 'OPEN') finished.add(prKey(pr));
    else if (pr.headRef) {
      const key = branchKey(pr.repo, pr.headRef);
      openByBranch.set(key, [...(openByBranch.get(key) ?? []), pr]);
    }
  }
  const facts = { openByBranch, finished };
  factsByList.set(prs, facts);
  return facts;
}

let listQueryId: string | undefined;

/** The farm's PR list as last collected. Reading it never starts a collection. */
export function cachedPrFacts(): PrFacts {
  if (!listQueryId) {
    const key = prListResourceKey();
    listQueryId = 'queryId' in key ? key.queryId : undefined;
  }
  const list = listQueryId ? peekServedPRList(listQueryId) : undefined;
  return list ? prFactsOf(list.prs) : NO_FACTS;
}

export interface SessionPrEvidence {
  createdPrs?: readonly NativeSessionCreatedPr[];
  cwdGit?: NativeSessionCwdGit;
  startedAt?: string;
}

/**
 * The PRs a session opened: those its host saw it create, and the open PRs of the branch it works on
 * that were opened after it started. A PR older than the session is somebody else's work, such as
 * one a reviewer was sent to look at.
 */
export function createdSessionPrs(
  { createdPrs, cwdGit, startedAt }: SessionPrEvidence,
  facts: PrFacts = cachedPrFacts(),
): NativeSessionPrLinkInput[] {
  const found = new Map<string, NativeSessionPrLinkInput>();
  // A host row crosses a trust boundary: only a well-formed GitHub PR becomes a link.
  for (const ref of Array.isArray(createdPrs) ? createdPrs : []) {
    const pr = parseGitHubPrWorkLinkFromUrl(githubPullUrl({ ...ref }));
    if (pr) found.set(nativeSessionPrKey(pr), { ...pr, role: 'created' });
  }
  const { repo, branch } = cwdGit ?? {};
  const started = Date.parse(startedAt ?? '');
  if (repo && branch)
    for (const pr of facts.openByBranch.get(branchKey(repo, branch)) ?? []) {
      if (!(Date.parse(pr.createdAt ?? '') >= started)) continue;
      const link = parseGitHubPrWorkLinkFromUrl(githubPullUrl({ repo: pr.repo, number: pr.pr }));
      if (link) found.set(nativeSessionPrKey(link), { ...link, branch, role: 'created' });
    }
  return [...found.values()];
}

interface PrRecord {
  workLinks: { prs: readonly NativeSessionPrLink[] };
  autoOverflow?: { prs?: readonly NativeSessionPrLink[] };
  dismissedAutoLinks: readonly string[];
}

/** Those of `prs` an automatic link would still add to the record, or would mark as opened by it. */
export function unlinkedPrs(
  record: PrRecord,
  prs: readonly NativeSessionPrLinkInput[],
): NativeSessionPrLinkInput[] {
  if (!prs.length) return [];
  const listed = new Map(record.workLinks.prs.map((pr) => [nativeSessionPrKey(pr), pr]));
  const parked = new Set((record.autoOverflow?.prs ?? []).map(nativeSessionPrKey));
  return prs.filter((pr) => {
    const key = nativeSessionPrKey(pr);
    const known = listed.get(key);
    if (known) return known.source === 'auto' && (known.role ?? 'linked') === 'linked';
    return (
      !parked.has(key) && !record.dismissedAutoLinks.includes(nativeSessionLinkIdentity('prs', key))
    );
  });
}

/** The PRs a list row shows this chat opened and its record does not have yet. */
export function newSessionPrs(
  record: PrRecord | undefined,
  session: SessionPrEvidence & { workerManaged?: boolean },
): NativeSessionPrLinkInput[] {
  // A worker's PRs are linked by its run's publication.
  return record && !session.workerManaged ? unlinkedPrs(record, createdSessionPrs(session)) : [];
}

const visiblePrs = new WeakMap<object, { facts: PrFacts; prs: NativeSessionPrLink[] }>();

/**
 * The record's PRs in pill order. The record lists the first ones attached and parks the rest, so
 * the newest ones are picked from both. Computed once per record and collected PR list.
 */
export function visibleSessionPrs(
  record: Pick<PrRecord, 'workLinks' | 'autoOverflow'>,
  facts: PrFacts = cachedPrFacts(),
): NativeSessionPrLink[] {
  const cached = visiblePrs.get(record);
  if (cached?.facts === facts) return cached.prs;
  const linked = [...record.workLinks.prs, ...(record.autoOverflow?.prs ?? [])];
  const known = linked.map(
    (pr): NativeSessionPrLink =>
      facts.finished.has(nativeSessionPrKey(pr)) ? { ...pr, finished: true } : pr,
  );
  const prs = sortNativeSessionPrs(known).slice(0, NATIVE_SESSION_LINK_CAPS.prs);
  visiblePrs.set(record, { facts, prs });
  return prs;
}

/** The record's PRs that `visible` leaves out, which search and repo counts still cover. */
export function hiddenSessionPrs(
  record: Pick<PrRecord, 'workLinks' | 'autoOverflow'> | undefined,
  visible: readonly NativeSessionPrLink[] = [],
): NativeSessionPrLink[] {
  const parked = record?.autoOverflow?.prs;
  if (!record || !parked?.length) return [];
  const shown = new Set(visible.map(nativeSessionPrKey));
  return [...record.workLinks.prs, ...parked].filter((pr) => !shown.has(nativeSessionPrKey(pr)));
}
