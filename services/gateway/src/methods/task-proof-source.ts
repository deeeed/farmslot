import path from 'node:path';

import {
  type AcceptanceCriterionStatus,
  acceptanceProofSourceFiles,
  type AcceptanceProofTarget,
  acceptanceRowSourceIssue,
  type AcceptanceStatusLedger,
  isTerminalRunStatus,
  qualifyAcceptanceProofSources,
  type Run,
} from '@farmslot/protocol';

import { type SlotLocality, slotPrefetchFiles, slotReadFileIfExists } from '../core/slot-io.js';
import type { AcceptanceStatusRead } from '../tasks/acceptance-status.js';

/** The commit a run's proof must match, and whether its output stays uncommitted. */
function runProofTarget(run: Run | undefined): AcceptanceProofTarget {
  if (!run) return {};
  const decision = run.decisions
    .slice()
    .reverse()
    .find(({ payload }) => payload?.kind === 'ready');
  const gate = decision?.payload?.kind === 'ready' ? decision.payload : undefined;
  const approved = run.engineState?.publishGate?.approvedPackageHash;
  // A gate resolved any other way (a fix turn, say) sends the worker on to a new head, so its
  // own no longer names the target until the next gate opens.
  const selected =
    gate &&
    (!decision?.resolvedAt ||
      isTerminalRunStatus(run.status) ||
      (approved !== undefined && approved === gate.prPackage?.packageHash));
  return {
    headSha: selected ? (gate.headSha ?? gate.prPackage?.headSha) : run.qaSource?.headSha,
    // A blind trial's worker must not commit; its reviews snapshot the working tree on purpose.
    uncommittedOutput: Boolean(run.engineState?.evalExperiment?.blind),
  };
}

/** Parse the files naming the source commits behind these rows, in one node request if it batches. */
async function readProofSources(
  io: SlotLocality,
  taskDir: string,
  rows: readonly AcceptanceCriterionStatus[],
): Promise<Map<string, unknown>> {
  const files = acceptanceProofSourceFiles(rows);
  const batch = await slotPrefetchFiles(
    io,
    files.map((file) => path.join(taskDir, file)),
  );
  const documents = new Map<string, unknown>();
  await Promise.all(
    files.map(async (file) => {
      const text = await slotReadFileIfExists(batch, path.join(taskDir, file));
      if (text === null) return;
      try {
        documents.set(file, JSON.parse(text));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        // A document that does not parse names no commit; null is reported as such.
        documents.set(file, null);
      }
    }),
  );
  return documents;
}

/**
 * Replace a display read's ledger with its verdicts as they stand for the run's reviewed commit.
 * The recorded file is not changed. As for an unreadable ledger, a failed check is returned and
 * never thrown: progress still describes the run, and the panel says why it shows no verdicts.
 */
export async function qualifyReadProofSource(
  io: SlotLocality,
  taskDir: string,
  read: AcceptanceStatusRead,
  run: Run | undefined,
): Promise<void> {
  if (!read.ledger) return;
  const proven = read.ledger.criteria.filter(({ verdict }) => verdict === 'proven');
  try {
    const documents = await readProofSources(io, taskDir, proven);
    read.ledger = qualifyAcceptanceProofSources(read.ledger, documents, runProofTarget(run));
  } catch (error) {
    read.error = `cannot check recipe proof source: ${(error as Error).message}`;
    console.warn(`[acceptance] ${read.error}`);
    read.ledger = null;
    delete read.source;
  }
}

/** Whether an execution behind this row ran on source other than the run's reviewed commit. */
export async function proofRanOnOtherSource(
  io: SlotLocality,
  taskDir: string,
  ledger: AcceptanceStatusLedger,
  row: AcceptanceCriterionStatus,
  run: Run | undefined,
): Promise<boolean> {
  const documents = await readProofSources(io, taskDir, [row]);
  return acceptanceRowSourceIssue(ledger, row, documents, runProofTarget(run)) !== undefined;
}
