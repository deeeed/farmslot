// ADR-080 Part A: how a parsed workbench search matches a row. The gateway applies it to its
// projection, and a client to the rows it lists itself when the caller may not read the workbench.
import { isTerminalRunStatus } from '../contracts/runs.js';
import type { WorkbenchLeaseSummary, WorkbenchRecord } from '../contracts/workbench.js';
import type { RunListRow } from '../runs/list-row.js';

import {
  matchesNativeSessionRepo,
  type NativeSessionHierarchy,
  type NativeSessionPrLink,
  nativeSessionTicketKey,
  type NativeSessionWorkLinks,
  resolveNativeSessionRepos,
} from './native-session-links.js';
import type { WorkbenchSearchQuery } from './workbench.js';

/** What a row is searched by; never part of the row itself. */
export interface WorkbenchSearchMetadata {
  project?: string;
  repo?: string;
  secondaryRepos?: string[];
  branch?: string;
  laneLabel?: string;
  openingPrompt?: string;
  parentSessionId?: string;
  prs: Array<{ host: string; repo: string; number: number }>;
  tickets: string[];
  runIds: string[];
  dropIds: string[];
  stateBucket: 'active' | 'closed';
  claimIds: string[];
  leaseRoles: WorkbenchLeaseSummary['role'][];
  /** More text for free-text words only, such as the titles and folders of a session's panes. */
  extraText?: string[];
}

function searchedPr(pr: { host: string; repo: string; number: number }) {
  return { host: pr.host.toLowerCase(), repo: pr.repo.toLowerCase(), number: pr.number };
}

/** Another principal's row is found by its state and leases only. */
export function foreignSearchMetadata(
  stateBucket: WorkbenchSearchMetadata['stateBucket'],
): WorkbenchSearchMetadata {
  return {
    prs: [],
    tickets: [],
    runIds: [],
    dropIds: [],
    stateBucket,
    claimIds: [],
    leaseRoles: [],
  };
}

/** A run's search fields, without its leases, which only the gateway knows. */
export function runSearchMetadata(
  run: Pick<RunListRow, 'id' | 'project' | 'branch' | 'ticketOrPr' | 'status' | 'prPublications'>,
  foreign: boolean,
): WorkbenchSearchMetadata {
  const base = foreignSearchMetadata(isTerminalRunStatus(run.status) ? 'closed' : 'active');
  if (foreign) return base;
  const prs = (run.prPublications ?? []).map(({ pr }) => searchedPr(pr));
  const { primaryRepo, secondaryRepos } = resolveNativeSessionRepos({
    project: run.project,
    prs,
  });
  return {
    ...base,
    project: run.project,
    ...(primaryRepo ? { repo: primaryRepo.toLowerCase() } : {}),
    ...(secondaryRepos.length
      ? { secondaryRepos: secondaryRepos.map((repo) => repo.toLowerCase()) }
      : {}),
    branch: run.branch ?? undefined,
    prs,
    tickets: run.ticketOrPr ? [run.ticketOrPr.toUpperCase()] : [],
    runIds: [run.id],
  };
}

/** A chat's search fields. */
export function chatSearchMetadata(
  workLinks: NativeSessionWorkLinks | undefined,
  hierarchy: NativeSessionHierarchy | undefined,
  openingPrompt: string | undefined,
  closed: boolean,
  extraPrs?: readonly Pick<NativeSessionPrLink, 'host' | 'repo' | 'number'>[],
  projectedSecondaryRepos?: readonly string[],
): WorkbenchSearchMetadata {
  const extraRepoRefs = [
    ...(extraPrs ?? []),
    ...(projectedSecondaryRepos ?? []).map((repo) => ({ repo })),
  ];
  const { primaryRepo, secondaryRepos } = resolveNativeSessionRepos(
    workLinks,
    undefined,
    extraRepoRefs,
  );
  const allPrs = [...(workLinks?.prs ?? []), ...(extraPrs ?? [])];
  return {
    ...foreignSearchMetadata(closed ? 'closed' : 'active'),
    project: workLinks?.project,
    repo: primaryRepo?.toLowerCase(),
    ...(secondaryRepos.length
      ? { secondaryRepos: secondaryRepos.map((repo) => repo.toLowerCase()) }
      : {}),
    branch: workLinks?.branch,
    laneLabel: hierarchy?.laneLabel,
    openingPrompt,
    parentSessionId: hierarchy?.parentSessionId,
    prs: allPrs.map(searchedPr),
    tickets: (workLinks?.tickets ?? []).map((ticket) => nativeSessionTicketKey(ticket)),
    runIds: workLinks?.runIds ?? [],
    dropIds: workLinks?.dropIds ?? [],
  };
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

function matchesLeaseQuery(searchMeta: WorkbenchSearchMetadata, leaseFilter: string): boolean {
  if (leaseFilter === 'any') return searchMeta.claimIds.length > 0;
  if (leaseFilter === 'holder' || leaseFilter === 'waiter') {
    return searchMeta.leaseRoles.includes(leaseFilter);
  }
  return searchMeta.claimIds.some((id) => id.toLowerCase().includes(leaseFilter));
}

function matchesPrQuery(
  searchMeta: WorkbenchSearchMetadata,
  pr: NonNullable<WorkbenchSearchQuery['pr']>,
): boolean {
  return searchMeta.prs.some(
    (entry) =>
      entry.number === pr.number &&
      (!pr.host || entry.host === pr.host) &&
      (!pr.repo || entry.repo === pr.repo),
  );
}

function matchesTextTokens(
  record: WorkbenchRecord,
  searchMeta: WorkbenchSearchMetadata,
  tokens: readonly string[],
): boolean {
  if (tokens.length === 0) return true;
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
    ...(searchMeta.extraText ?? []),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return tokens.every((token) => haystack.includes(token.toLowerCase()));
}

/** Every word must be in the opening prompt; a row without one never matches. */
function matchesPromptQuery(searchMeta: WorkbenchSearchMetadata, words: string): boolean {
  const prompt = searchMeta.openingPrompt?.toLowerCase() ?? '';
  return words
    .toLowerCase()
    .split(/\s+/)
    .every((word) => prompt.includes(word));
}

function matchesWorkQuery(
  searchMeta: WorkbenchSearchMetadata,
  query: WorkbenchSearchQuery,
): boolean {
  if (query.repo) {
    if (
      !matchesNativeSessionRepo(
        query.repo,
        searchMeta.repo,
        searchMeta.prs,
        searchMeta.project,
        searchMeta.secondaryRepos,
      )
    ) {
      return false;
    }
  }
  if (query.pr && !matchesPrQuery(searchMeta, query.pr)) return false;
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
  return true;
}

/** Whether a row answers every qualifier and word of `query`. */
export function matchesWorkbenchQuery(
  record: WorkbenchRecord,
  searchMeta: WorkbenchSearchMetadata,
  query: WorkbenchSearchQuery | undefined,
): boolean {
  if (!query) return true;
  if (query.kind && !matchesKindQuery(record, query.kind)) return false;
  if (query.lease && !matchesLeaseQuery(searchMeta, query.lease)) return false;
  if (query.state && searchMeta.stateBucket !== query.state) return false;
  if (!matchesWorkQuery(searchMeta, query)) return false;
  if (query.prompt && !matchesPromptQuery(searchMeta, query.prompt)) return false;
  return matchesTextTokens(record, searchMeta, query.text);
}
