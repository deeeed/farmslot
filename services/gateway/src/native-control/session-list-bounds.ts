// Bounds what ended sessions add to `native.session.list`, whose size grows with their number.
import {
  formatInlineLiveSessionCost,
  type LiveSessionUsage,
  type NativeSessionCapabilities,
  type NativeSessionSummary,
} from '@farmslot/protocol';

type ListedRow = { id: string; state?: NativeSessionSummary['state'] } & Partial<
  Pick<
    NativeSessionSummary,
    | 'capabilities'
    | 'liveUsage'
    | 'model'
    | 'nativeSessionPath'
    | 'observedModel'
    | 'processIdentity'
    | 'processPid'
    | 'processStopped'
    | 'processStopReason'
    | 'resultSchema'
    | 'safeReadRoots'
  >
>;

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
    processPid,
    processStopReason: _reason,
    resultSchema: _schema,
    safeReadRoots: _roots,
    ...kept
  } = row;
  const { capabilities } = row;
  const compact: ListedRow = kept;
  if (capabilities) compact.capabilities = endedCapabilities(capabilities);
  const cost = liveUsage && costOnly(liveUsage, row.observedModel ?? row.model);
  if (cost) compact.liveUsage = cost;
  // Clients refuse to resume a session whose process may still run.
  if (processPid && !row.processStopped) compact.processPid = processPid;
  return compact as T;
}

/**
 * Every session stays listed, in order, and one that has not ended keeps its whole row. Ended ones
 * keep all that lists, search, grouping and Live Plan read, links and prompt start included.
 */
export function boundListedSessions<T extends ListedRow>(rows: readonly T[]): T[] {
  return rows.map((row) =>
    row.state === 'closed' || row.state === 'failed' ? closedRow(row) : row,
  );
}
