import { statSync } from 'node:fs';

import type { NativeSessionInfo } from '@farmslot/protocol';

import type { SessionRecord } from './types.js';

/**
 * Journal size and start time from file metadata, and the turn count from folded analytics.
 * Never opens the journal (ADR-079): a stat is constant-time however large the journal grows.
 */
export function sessionGrowth(
  record: Partial<Pick<SessionRecord, 'eventWindow' | 'analytics'>>,
): Pick<NativeSessionInfo, 'journalBytes' | 'startedAt' | 'turnCount'> {
  const turnCount = record.analytics?.totalTurns;
  const journal = record.eventWindow?.journal;
  // A journal not yet written (or archived meanwhile) has no size to report.
  const stats = journal ? statSync(journal, { throwIfNoEntry: false }) : undefined;
  return {
    ...(stats ? { journalBytes: stats.size } : {}),
    ...(stats && stats.birthtimeMs > 0 ? { startedAt: stats.birthtime.toISOString() } : {}),
    ...(turnCount !== undefined ? { turnCount } : {}),
  };
}
