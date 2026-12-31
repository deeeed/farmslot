import type { EvalTrialNativeHost } from '../contracts/eval-isolation.js';

import type { NativeSessionInfo } from './native-session.js';

/**
 * Session growth from journal metadata (`fs.stat`) and folded analytics, never from a journal read
 * (ADR-079). Absent on older hosts.
 */
export interface NativeSessionGrowth {
  /** Size of the session journal on disk. */
  journalBytes?: number;
  /** Lifetime completed turns. */
  turnCount?: number;
  /** When the session journal was created. */
  startedAt?: string;
}

/** One running subagent, as a session row shows it. */
export interface NativeSessionActiveSubagent {
  /** The id the session view selects it by. */
  id: string;
  label: string;
  startedAt?: string;
}

/** Subagents running now, kept in host memory. Absent when none run and on older hosts. */
export interface NativeSessionActiveSubagents {
  /** Running subagents tracked in host analytics, including those past the `activeSubagents` cap (up to analytics retention). */
  activeSubagentCount?: number;
  activeSubagents?: NativeSessionActiveSubagent[];
}

/** A PR a tool call of this session opened, read by its host from that call's own result. */
export interface NativeSessionCreatedPr {
  repo: string;
  number: number;
}

/** What the session's turns produced, kept by the host. Absent on older hosts. */
export interface NativeSessionTurnReport {
  /** Start of the last assistant message of the last finished turn. Not in list rows. */
  lastTurnText?: string;
  /** When the last turn ended. */
  lastTurnEndedAt?: string;
  /** The last turn ended in an error; the session itself may still take input. */
  lastTurnFailed?: true;
  /** The PRs this session opened with `gh pr create`, oldest first. */
  createdPrs?: NativeSessionCreatedPr[];
}

/** What the host adds to a session when it reports it. */
export interface NativeSessionHostReport
  extends NativeSessionGrowth, NativeSessionActiveSubagents, NativeSessionTurnReport {
  /** Started with operator-given environment values, which the host never reports. */
  customEnvironment?: true;
  /** Only in the reply to a native eval trial's worker launch or resume. */
  nativeHost?: EvalTrialNativeHost;
}

/**
 * A native.session.list row. The slash-command catalog and instruction metadata are detail-only:
 * the catalog alone averages ~15 KB a session, so list rows omit both and the last turn's text, and
 * read, inspect and subscribe pages carry them for the open session.
 */
export type NativeSessionSummary = Omit<
  NativeSessionInfo,
  'availableCommands' | 'instructions' | 'lastTurnText'
>;

export function nativeSessionSummary(session: NativeSessionInfo): NativeSessionSummary {
  // A current host or node already sends summaries; pass them through without a copy.
  if (
    !('availableCommands' in session) &&
    !('instructions' in session) &&
    !('lastTurnText' in session)
  )
    return session;
  const {
    availableCommands: _availableCommands,
    instructions: _instructions,
    lastTurnText: _lastTurnText,
    ...summary
  } = session;
  return summary;
}
