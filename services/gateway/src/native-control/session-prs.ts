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

let readsPrList: (ownerId: string) => boolean = () => false;
let listFacts: Map<string, PrFacts> | undefined;

/** Who sees the farm's whole PR list. Everybody else has a filtered board, and no facts from it. */
export function setPrListReaders(allowed: (ownerId: string) => boolean): void {
  readsPrList = allowed;
}

/** The farm's PR list as last collected, for a session owner. Reading it never collects it. */
export function cachedPrFacts(ownerId: string | undefined): PrFacts {
  if (!ownerId) return NO_FACTS;
  // One authority check per owner for all the rows of an answer.
  if (!listFacts) {
    listFacts = new Map();
    queueMicrotask(() => (listFacts = undefined));
  }
  const known = listFacts.get(ownerId);
  if (known) return known;
  const facts = readsPrList(ownerId) ? collectedPrFacts() : NO_FACTS;
  listFacts.set(ownerId, facts);
  return facts;
}

function collectedPrFacts(): PrFacts {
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
  turnStartedAt?: string;
  lastTurnEndedAt?: string;
}

/** Branches a PR never comes from in its own repository: such a head is a fork's. */
const SHARED_BRANCHES = new Set(['main', 'master', 'develop', 'trunk']);

/**
 * Whether the session was at work at `at`: another chat may use the same checkout later. A host too
 * old to say when a turn ended has proof only while one runs.
 */
function workedAt(session: SessionPrEvidence, at: number): boolean {
  const { startedAt, turnStartedAt, lastTurnEndedAt } = session;
  const end = turnStartedAt ? Infinity : Date.parse(lastTurnEndedAt ?? '');
  return at >= Date.parse(startedAt ?? '') && at <= end;
}

/**
 * The PRs a session opened: those its host saw it create, and the open PRs of the branch it works on
 * that were opened between its start and the end of its last turn. A PR older than the session is
 * somebody else's work, such as one a reviewer was sent to look at.
 */
export function createdSessionPrs(
  session: SessionPrEvidence,
  facts: PrFacts,
): NativeSessionPrLinkInput[] {
  const { createdPrs, cwdGit } = session;
  const found = new Map<string, NativeSessionPrLinkInput>();
  // A host row crosses a trust boundary: only a well-formed GitHub PR becomes a link.
  for (const ref of Array.isArray(createdPrs) ? createdPrs : []) {
    const pr = parseGitHubPrWorkLinkFromUrl(githubPullUrl({ ...ref }));
    if (pr) found.set(nativeSessionPrKey(pr), { ...pr, role: 'created' });
  }
  const { repo, branch } = cwdGit ?? {};
  if (repo && branch && !SHARED_BRANCHES.has(branch))
    for (const pr of facts.openByBranch.get(branchKey(repo, branch)) ?? []) {
      if (!workedAt(session, Date.parse(pr.createdAt ?? ''))) continue;
      const link = parseGitHubPrWorkLinkFromUrl(githubPullUrl({ repo: pr.repo, number: pr.pr }));
      if (link) found.set(nativeSessionPrKey(link), { ...link, branch, role: 'created' });
    }
  return [...found.values()];
}

interface PrRecord {
  workLinks: { prs: readonly NativeSessionPrLink[] };
  autoOverflow?: { prs?: readonly NativeSessionPrLink[] };
}
type OwnedPrRecord = PrRecord & { ownerPrincipalId?: string };
type DismissiblePrRecord = PrRecord & { dismissedAutoLinks: readonly string[] };

/** Read once per record, which a change replaces as a whole: rows ask again on every refresh. */
function oncePerRecord<R extends object, T>(read: (record: R) => T): (record: R) => T {
  const known = new WeakMap<R, T>();
  return (record) => {
    const value = known.get(record) ?? read(record);
    known.set(record, value);
    return value;
  };
}

const linkedPrs = oncePerRecord(({ workLinks, autoOverflow }: PrRecord) => [
  ...workLinks.prs,
  ...(autoOverflow?.prs ?? []),
]);
const linkedByKey = oncePerRecord(
  (record: PrRecord) => new Map(linkedPrs(record).map((pr) => [nativeSessionPrKey(pr), pr])),
);
const dismissedLinks = oncePerRecord(
  ({ dismissedAutoLinks }: DismissiblePrRecord) => new Set(dismissedAutoLinks),
);

/** Those of `prs` an automatic link would still add to the record, or would mark as opened by it. */
export function unlinkedPrs(
  record: DismissiblePrRecord,
  prs: readonly NativeSessionPrLinkInput[],
): NativeSessionPrLinkInput[] {
  return prs.filter((pr) => {
    const key = nativeSessionPrKey(pr);
    const known = linkedByKey(record).get(key);
    if (known) return known.source === 'auto' && (known.role ?? 'linked') === 'linked';
    return !dismissedLinks(record).has(nativeSessionLinkIdentity('prs', key));
  });
}

/** The PRs a list row shows this chat opened and its record does not have yet. */
export function newSessionPrs(
  record: (OwnedPrRecord & DismissiblePrRecord & { leadDriven?: object }) | undefined,
  session: SessionPrEvidence & { workerManaged?: boolean },
): NativeSessionPrLinkInput[] {
  // A worker's PRs are linked by its run's publication, unless a lead drives it.
  if (!record || (session.workerManaged && !record.leadDriven)) return [];
  return unlinkedPrs(record, createdSessionPrs(session, cachedPrFacts(record.ownerPrincipalId)));
}

interface OrderedPrs {
  facts: PrFacts;
  visible: NativeSessionPrLink[];
  hidden: NativeSessionPrLink[];
}
const orderedPrs = new WeakMap<object, OrderedPrs>();

/** Computed once per record and collected PR list. */
function orderedSessionPrs(record: OwnedPrRecord, facts: PrFacts): OrderedPrs {
  const cached = orderedPrs.get(record);
  if (cached?.facts === facts) return cached;
  const known = linkedPrs(record).map(
    (pr): NativeSessionPrLink =>
      facts.finished.has(nativeSessionPrKey(pr)) ? { ...pr, finished: true } : pr,
  );
  const sorted = sortNativeSessionPrs(known);
  const cap = NATIVE_SESSION_LINK_CAPS.prs;
  const ordered = { facts, visible: sorted.slice(0, cap), hidden: sorted.slice(cap) };
  orderedPrs.set(record, ordered);
  return ordered;
}

/**
 * The record's PRs in pill order. The record lists the first ones attached and parks the rest, so
 * the newest ones are picked from both.
 */
export function visibleSessionPrs(
  record: OwnedPrRecord,
  facts: PrFacts = cachedPrFacts(record.ownerPrincipalId),
): NativeSessionPrLink[] {
  return orderedSessionPrs(record, facts).visible;
}

/** The record's PRs past the ones a list shows, which search and repo counts still cover. */
export function hiddenSessionPrs(record: OwnedPrRecord | undefined): NativeSessionPrLink[] {
  return record ? orderedSessionPrs(record, cachedPrFacts(record.ownerPrincipalId)).hidden : [];
}
