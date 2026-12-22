// Sessions rows for a principal the gateway refuses the admin-only workbench: their own chats, and
// the runs `run.list` gives an operator, searched by the workbench's own rules.
import {
  boundSecondaryRepos,
  chatSearchMetadata,
  decisionNeedsOperator,
  isStandaloneNativeSessionWaiting,
  matchesWorkbenchQuery,
  type NativeSessionInfo,
  parseWorkbenchSearchQuery,
  resolveNativeSessionRepos,
  type RunListRow,
  runSearchMetadata,
  taskTitleText,
  type WorkbenchExecutionState,
  type WorkbenchRecord,
  workbenchRowKey,
  type WorkbenchSearchMetadata,
  type WorkbenchSearchQuery,
} from '@farmslot/protocol';

import { nativeSessionTitle } from './sessions-screen';

/**
 * A chat from the owner's own `native.session.list`, for a principal the gateway refuses the
 * admin-only workbench: the row shows what that inventory says and nothing else.
 */
export function ownChatRecord(session: NativeSessionInfo): WorkbenchRecord {
  const { executionNodeId, hierarchy, id, workLinks } = session;
  const ref = { entity: 'native' as const, executionNodeId, sessionId: id };
  const waiting = isStandaloneNativeSessionWaiting(session);
  const since = session.pendingRequestSince ?? '';
  const extra = session.secondaryRepos?.map((repo) => ({ repo }));
  const resolved = resolveNativeSessionRepos(workLinks, session.cwdGit, extra);
  const secondaryRepos = session.secondaryRepos?.length
    ? session.secondaryRepos
    : resolved.secondaryRepos;
  const repo =
    workLinks?.repo ??
    (resolved.primaryRepo !== workLinks?.project ? resolved.primaryRepo : undefined);
  return {
    key: workbenchRowKey(ref),
    ref,
    archetype: 'native-chat',
    title: session.name?.trim() || nativeSessionTitle(session),
    roles: {},
    current: { transport: 'native', executionNodeId, sessionId: id, state: chatState(session) },
    executionCount: 1,
    ...(hierarchy
      ? {
          parentKey: workbenchRowKey({
            entity: 'native',
            executionNodeId: hierarchy.parentExecutionNodeId ?? 'local',
            sessionId: hierarchy.parentSessionId,
          }),
        }
      : {}),
    links: {
      prs: (workLinks?.prs ?? []).map(({ repo, number }) => ({ repo, number })),
      prCount: Math.max(session.prCount ?? 0, workLinks?.prs.length ?? 0),
      ticketCount: workLinks?.tickets.length ?? 0,
      runCount: workLinks?.runIds.length ?? 0,
      dropCount: workLinks?.dropIds.length ?? 0,
    },
    tmuxLinkCount: 0,
    workspace: {
      project: workLinks?.project,
      ...(repo ? { repo } : {}),
      ...(secondaryRepos.length ? { secondaryRepos } : {}),
      ...(session.secondaryRepoCount ? { secondaryRepoCount: session.secondaryRepoCount } : {}),
      branch: workLinks?.branch,
    },
    attention: {
      ...(waiting ? { direct: { reason: 'pending-request', since } } : {}),
      descendantCount: 0,
    },
    leases: [],
    leasesOverflow: false,
    layers: {
      passive: { failingChecks: 0 },
      ...(session.observableWork ? { observableWork: session.observableWork } : {}),
    },
    updatedAt: since,
    revision: '',
  };
}

/** Whether a listed run is someone else's, whose content Sessions never shows. */
export function isForeignRun(run: RunListRow, principalId: string | null): boolean {
  const owner = run.createdByPrincipalId ?? run.nativeOwnerPrincipalId;
  return Boolean(owner) && owner !== principalId;
}

/**
 * A run from `run.list`, for the same principal: the gateway lets an operator list runs, not the
 * workbench. Leases and pull request checks are only in the projection, so the row leaves them out,
 * and another principal's run is redacted as the projection redacts it.
 */
export function listedRunRecord(run: RunListRow, principalId: string | null): WorkbenchRecord {
  const ref = { entity: 'run' as const, runId: run.id };
  const base: WorkbenchRecord = {
    key: workbenchRowKey(ref),
    ref,
    archetype: 'run',
    title: 'another principal',
    roles: {},
    executionCount: 0,
    links: { prs: [], prCount: 0, ticketCount: 0, runCount: 0, dropCount: 0 },
    tmuxLinkCount: 0,
    attention: { descendantCount: 0 },
    leases: [],
    leasesOverflow: false,
    layers: { passive: { failingChecks: 0 } },
    updatedAt: run.updatedAt,
    revision: '',
  };
  if (isForeignRun(run, principalId)) return { ...base, foreignRedacted: true };
  const { origin, status } = run;
  const prs = run.prPublications ?? [];
  const runRepos = resolveNativeSessionRepos({
    project: run.project,
    prs: prs.map(({ pr }) => pr),
  });
  const derivedRunRepo =
    runRepos.primaryRepo && runRepos.primaryRepo !== run.project ? runRepos.primaryRepo : undefined;
  const { secondaryRepos: runSecondaryRepos, secondaryRepoCount: runSecondaryRepoCount } =
    boundSecondaryRepos(runRepos.secondaryRepos);
  const decision = run.decisions.find(decisionNeedsOperator);
  const direct = decision
    ? { reason: 'decision' as const, since: decision.createdAt }
    : status === 'blocked'
      ? { reason: 'blocked' as const, since: run.updatedAt }
      : undefined;
  return {
    ...base,
    title: (run.summary ? taskTitleText(run.summary) : '') || run.ticketOrPr || run.id,
    ...(origin
      ? {
          parentKey: workbenchRowKey({
            entity: 'native',
            executionNodeId: origin.executionNodeId,
            sessionId: origin.sessionId,
          }),
        }
      : {}),
    links: {
      ...base.links,
      prs: prs.slice(0, 3).map(({ pr }) => ({ repo: pr.repo, number: pr.number })),
      prCount: prs.length,
      ticketCount: run.ticketOrPr ? 1 : 0,
    },
    workspace: {
      slotId: run.slotId || undefined,
      project: run.project,
      ...(derivedRunRepo ? { repo: derivedRunRepo } : {}),
      ...(runSecondaryRepos.length > 0 ? { secondaryRepos: runSecondaryRepos } : {}),
      ...(runSecondaryRepoCount ? { secondaryRepoCount: runSecondaryRepoCount } : {}),
      branch: run.branch || undefined,
    },
    attention: { ...(direct ? { direct } : {}), descendantCount: 0 },
    layers: { ...base.layers, run: { runId: run.id, status } },
  };
}

/** A view's search over rows the caller lists, for a principal refused the workbench. */
export interface OwnRowSearch {
  query: WorkbenchSearchQuery;
  /** Closed rows are wanted: by a typed `state:`, or else by the toggle. */
  closed: boolean;
}

/** Nothing for text the workbench grammar refuses; the list says why. */
export function ownRowSearch(raw: string, showClosed: boolean): OwnRowSearch | null {
  const parsed = parseWorkbenchSearchQuery(raw.trim());
  if (!parsed.ok) return null;
  const query = parsed.value;
  return { query, closed: query.state ? query.state === 'closed' : showClosed };
}

/** Whether a search can find closed runs, the only ones that need the run history. */
export function searchesClosedRuns(search: OwnRowSearch | null): boolean {
  // Only chats have an opening prompt, and a search these rows cannot answer reads nothing.
  if (!search?.closed || search.query.prompt || ownRowSearchLimit(search)) return false;
  return (search.query.kind ?? 'run') === 'run';
}

/** Why the caller's own rows cannot answer a search; empty when they can. */
export function ownRowSearchLimit(search: OwnRowSearch | null): string {
  return search?.query.lease ? 'Searching by lease needs access to the workbench.' : '';
}

function answersOwnSearch(
  search: OwnRowSearch,
  record: WorkbenchRecord,
  fields: WorkbenchSearchMetadata,
): boolean {
  if (fields.stateBucket === 'closed' && !search.closed) return false;
  return matchesWorkbenchQuery(record, fields, search.query);
}

export function searchOwnChats(
  chats: readonly NativeSessionInfo[],
  search: OwnRowSearch,
): WorkbenchRecord[] {
  return chats.flatMap((chat) => {
    const record = ownChatRecord(chat);
    const closed = record.current?.state === 'closed';
    const fields = chatSearchMetadata(
      chat.workLinks,
      chat.hierarchy,
      chat.openingPromptSnippet,
      closed,
      undefined,
      chat.secondaryRepos,
    );
    return answersOwnSearch(search, record, fields) ? [record] : [];
  });
}

export function searchListedRuns(
  runs: readonly RunListRow[],
  principalId: string | null,
  search: OwnRowSearch,
): WorkbenchRecord[] {
  return runs.flatMap((run) => {
    const record = listedRunRecord(run, principalId);
    const fields = runSearchMetadata(run, Boolean(record.foreignRedacted));
    return answersOwnSearch(search, record, fields) ? [record] : [];
  });
}

function chatState({ state }: NativeSessionInfo): WorkbenchExecutionState {
  if (state === 'running') return 'active';
  if (state === 'starting' || state === 'failed' || state === 'closed') return state;
  return state === 'closing' ? 'closed' : 'idle';
}
