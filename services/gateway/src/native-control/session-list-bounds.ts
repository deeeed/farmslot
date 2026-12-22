// Bounds what ended sessions add to `native.session.list`, whose size grows with their number.
import {
  formatInlineLiveSessionCost,
  type LiveSessionUsage,
  type NativeSessionCapabilities,
  type NativeSessionLinkProjection,
  type NativeSessionSummary,
  type NativeSessionWorkLinks,
} from '@farmslot/protocol';

type ListedRow = { id: string; state?: NativeSessionSummary['state'] } & Partial<
  Pick<
    NativeSessionSummary,
    | 'capabilities'
    | 'closedAt'
    | 'liveUsage'
    | 'model'
    | 'nativeSessionPath'
    | 'observedModel'
    | 'processIdentity'
    | 'processPid'
    | 'processStopReason'
    | 'resultSchema'
    | 'safeReadRoots'
  >
> &
  Pick<NativeSessionLinkProjection, 'openingPromptSnippet' | 'prCount' | 'workLinks'>;

/** Link bytes the most recently closed sessions may use before older ones keep a preview. */
const CLOSED_LINK_BUDGET_BYTES = 16 * 1024;
/** Newest links of each kind a row past the budget keeps. */
const LINK_PREVIEW = 1;
const CLOSED_PROMPT_CHARS = 80;

const LINK_KINDS = ['prs', 'tickets', 'runIds', 'dropIds'] as const;

/** The cost a list shows for the session, priced from its tokens if the runner gave no price. */
function costOnly(
  usage: LiveSessionUsage,
  model: string | undefined,
): LiveSessionUsage | undefined {
  const cost = formatInlineLiveSessionCost({ liveUsage: usage, model });
  if (!cost) return undefined;
  const { final, observedAt, runner, sessionKey } = usage;
  const { costSource, costUsd } = cost;
  return { available: true, costSource, costUsd, final, observedAt, runner, sessionKey };
}

/** What an ended session can still do: resume. The rest describes input to a live runner. */
function endedCapabilities(all: NativeSessionCapabilities): NativeSessionCapabilities {
  const { approvals, interrupt, modes, questions, resume, streaming, tools } = all;
  const { resumeAcrossWorkspaces, resumeUnavailableReason } = all;
  return {
    ...{ approvals, interrupt, modes, questions, resume, streaming, tools },
    ...(resumeAcrossWorkspaces ? { resumeAcrossWorkspaces } : {}),
    ...(resumeUnavailableReason ? { resumeUnavailableReason } : {}),
  };
}

/** Drops what only the open session's own reads use: process evidence and launch settings. */
function closedRow<T extends ListedRow>(row: T): T {
  const {
    liveUsage,
    nativeSessionPath: _path,
    processIdentity: _identity,
    processPid: _pid,
    processStopReason: _reason,
    resultSchema: _schema,
    safeReadRoots: _roots,
    ...kept
  } = row;
  const { capabilities, openingPromptSnippet } = row;
  const compact: ListedRow = kept;
  if (capabilities) compact.capabilities = endedCapabilities(capabilities);
  const cost = liveUsage && costOnly(liveUsage, row.observedModel ?? row.model);
  if (cost) compact.liveUsage = cost;
  if (openingPromptSnippet)
    compact.openingPromptSnippet = openingPromptSnippet.slice(0, CLOSED_PROMPT_CHARS);
  return compact as T;
}

function linkPreview(
  links: NativeSessionWorkLinks,
  prCount: number | undefined,
): Pick<NativeSessionLinkProjection, 'prCount' | 'workLinks' | 'workLinkTotals'> | undefined {
  if (LINK_KINDS.every((kind) => links[kind].length <= LINK_PREVIEW)) return undefined;
  return {
    workLinks: {
      ...links,
      // Stored in the order they were attached, so the newest are last.
      prs: links.prs.slice(-LINK_PREVIEW).map(({ branch: _b, role: _r, ...pr }) => pr),
      tickets: links.tickets.slice(-LINK_PREVIEW).map(({ url: _url, ...ticket }) => ticket),
      runIds: links.runIds.slice(-LINK_PREVIEW),
      dropIds: links.dropIds.slice(-LINK_PREVIEW),
    },
    workLinkTotals: {
      prs: links.prs.length,
      tickets: links.tickets.length,
      runIds: links.runIds.length,
      dropIds: links.dropIds.length,
    },
    ...(links.prs.length > LINK_PREVIEW ? { prCount: prCount ?? links.prs.length } : {}),
  };
}

/**
 * Every session stays listed, in order, and a session that has not ended keeps its whole row.
 * Ended ones keep what lists, search and grouping show; `native.session.read` has the rest.
 */
export function boundListedSessions<T extends ListedRow>(rows: readonly T[]): T[] {
  const bounded = rows.map((row) =>
    row.state === 'closed' || row.state === 'failed' ? closedRow(row) : row,
  );
  const linked = bounded.flatMap((row, index) =>
    row.workLinks && row !== rows[index] ? [{ row, index, links: row.workLinks }] : [],
  );
  linked.sort((a, b) => (b.row.closedAt ?? '').localeCompare(a.row.closedAt ?? ''));
  let budget = CLOSED_LINK_BUDGET_BYTES;
  for (const { row, index, links } of linked) {
    const bytes = Buffer.byteLength(JSON.stringify(links));
    if (bytes <= budget) {
      budget -= bytes;
      continue;
    }
    budget = 0;
    const preview = linkPreview(links, row.prCount);
    if (preview) bounded[index] = { ...row, ...preview };
  }
  return bounded;
}
