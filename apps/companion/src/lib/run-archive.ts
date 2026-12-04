import { isArchivableRun, Methods, type Run, type RunArchiveResult } from '@farmslot/protocol';

/** Matches Command Center's `SLOT_OPERATION_TIMEOUT_MS`: archiving a run may release a held slot. */
export const RUN_ARCHIVE_TIMEOUT_MS = 5 * 60_000;

export type ArchivableRunCandidate = Pick<Run, 'status' | 'steps'> & {
  archivedAt?: string | null;
  decisions?: ReadonlyArray<{ resolvedAt?: string }>;
};

export interface RunArchiveRequestClient {
  request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeout?: number | null,
  ): Promise<T>;
}

/** Whether Companion should offer the Archive action for this run right now. */
export function canArchiveCompanionRun(
  run: ArchivableRunCandidate | null | undefined,
  actionable: boolean,
): boolean {
  return Boolean(actionable && run && !run.archivedAt && isArchivableRun(run));
}

export function runArchiveConfirmationCopy(run: Pick<Run, 'ticketOrPr' | 'slotId'>): {
  title: string;
  message: string;
} {
  const slotClause = run.slotId
    ? `and release slot ${run.slotId} if still held`
    : 'and release its slot if held';
  return {
    title: 'Archive run?',
    message: `Archive ${run.ticketOrPr}? This moves the run to history ${slotClause}.`,
  };
}

export async function archiveCompanionRun(
  client: RunArchiveRequestClient,
  runId: string,
): Promise<RunArchiveResult> {
  return client.request<RunArchiveResult>(Methods.RUN_ARCHIVE, { runId }, RUN_ARCHIVE_TIMEOUT_MS);
}
