import path from 'node:path';

import {
  acceptanceProofSummaryPaths,
  type AcceptanceProofTarget,
  type AcceptanceStatusLedger,
  isTerminalRunStatus,
  qualifyAcceptanceProofSources,
  type Run,
} from '@farmslot/protocol';

import { type SlotLocality, slotPrefetchFiles, slotReadFileIfExists } from '../core/slot-io.js';

/** The commit a run's proof must match, and whether its output stays uncommitted. */
export function runProofTarget(run: Run | undefined): AcceptanceProofTarget {
  if (!run) return {};
  // A blind trial's worker must not commit; its reviews snapshot the working tree on purpose.
  const uncommittedOutput = Boolean(run.engineState?.evalExperiment?.blind);
  const gate = run.decisions
    .slice()
    .reverse()
    .find(({ payload }) => payload?.kind === 'ready');
  // After a resolved or stale gate the worker may commit and prove again, so its head is no
  // longer the target until the next gate selects one.
  const headSha =
    gate?.payload?.kind === 'ready' &&
    !gate.payload.stale &&
    (!gate.resolvedAt || isTerminalRunStatus(run.status))
      ? (gate.payload.prPackage?.headSha ?? gate.payload.headSha)
      : run.qaSource?.headSha;
  return { headSha, uncommittedOutput };
}

/** Read the summaries of the attempts behind these rows, in one node request when it batches. */
export async function readProofSummaries(
  io: SlotLocality,
  taskDir: string,
  rows: AcceptanceStatusLedger['criteria'],
): Promise<Map<string, unknown>> {
  const files = [...new Set(rows.flatMap(acceptanceProofSummaryPaths))];
  const batch = await slotPrefetchFiles(
    io,
    files.map((file) => path.join(taskDir, file)),
  );
  const summaries = new Map<string, unknown>();
  await Promise.all(
    files.map(async (file) => {
      const text = await slotReadFileIfExists(batch, path.join(taskDir, file));
      if (text === null) return;
      try {
        summaries.set(file, JSON.parse(text));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        // A summary that does not parse names no commit; null is reported as such.
        summaries.set(file, null);
      }
    }),
  );
  return summaries;
}

/** The ledger as it stands for the run's reviewed commit; the recorded file is not changed. */
export async function qualifyLedgerProofSource(
  io: SlotLocality,
  taskDir: string,
  ledger: AcceptanceStatusLedger,
  run: Run | undefined,
): Promise<AcceptanceStatusLedger> {
  const proven = ledger.criteria.filter(({ verdict }) => verdict === 'proven');
  const summaries = await readProofSummaries(io, taskDir, proven);
  return summaries.size
    ? qualifyAcceptanceProofSources(ledger, summaries, runProofTarget(run))
    : ledger;
}
