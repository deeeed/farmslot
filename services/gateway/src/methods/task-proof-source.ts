import path from 'node:path';

import {
  type AcceptanceCriterionStatus,
  acceptanceProofSourceFiles,
  type AcceptanceProofTarget,
  acceptanceRowSourceIssue,
  type AcceptanceStatusLedger,
  type InheritedAcceptanceProvenance,
  isTerminalRunStatus,
  qualifyAcceptanceProofSources,
  type Run,
} from '@farmslot/protocol';

import { lazyImport } from '../core/lazy-import.js';
import { type SlotLocality, slotPrefetchFiles, slotReadFileIfExists } from '../core/slot-io.js';
import type { AcceptanceStatusRead } from '../tasks/acceptance-status.js';

const loadRunStore = lazyImport(() => import('../runs/store.js'));
const loadRetainedArtifacts = lazyImport(() => import('../run-completion/retained-artifacts.js'));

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

/** Parse the files that name the source commits behind these rows; absent ones stay absent. */
async function readProofSources(
  rows: readonly AcceptanceCriterionStatus[],
  readText: (file: string) => Promise<string | null | undefined>,
): Promise<Map<string, unknown>> {
  const documents = new Map<string, unknown>();
  await Promise.all(
    acceptanceProofSourceFiles(rows).map(async (file) => {
      const text = await readText(file);
      if (text === null || text === undefined) return;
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

/** Read them from the task directory, in one node request when it batches. */
async function readTaskProofSources(
  io: SlotLocality,
  taskDir: string,
  rows: readonly AcceptanceCriterionStatus[],
): Promise<Map<string, unknown>> {
  const batch = await slotPrefetchFiles(
    io,
    acceptanceProofSourceFiles(rows).map((file) => path.join(taskDir, file)),
  );
  return readProofSources(rows, (file) => slotReadFileIfExists(batch, path.join(taskDir, file)));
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
    const documents = await readTaskProofSources(io, taskDir, proven);
    read.ledger = qualifyAcceptanceProofSources(read.ledger, documents, runProofTarget(run));
  } catch (error) {
    read.error = `cannot check recipe proof source: ${(error as Error).message}`;
    console.warn(`[acceptance] ${read.error}`);
    read.ledger = null;
    delete read.source;
  }
}

/** The parent's verdicts as they stand for its own approved head, from its retained package. */
async function qualifyInheritedRows(
  rows: readonly AcceptanceCriterionStatus[],
  { parentRunId, headSha }: InheritedAcceptanceProvenance,
): Promise<AcceptanceCriterionStatus[]> {
  const [{ getRunWithArchived }, { readOptionalRetainedRunText }] = await Promise.all([
    loadRunStore(),
    loadRetainedArtifacts(),
  ]);
  const parent = await getRunWithArchived(parentRunId);
  const approved = parent?.engineState?.publishGate?.approvedPackageHash;
  const bundle = parent?.decisions
    .map(({ payload }) => (payload?.kind === 'ready' ? payload.prPackage : undefined))
    .find((prPackage) => prPackage && prPackage.packageHash === approved)?.artifactBundle;
  if (!parent || !bundle) throw new Error(`parent run ${parentRunId} has no approved package`);
  const documents = await readProofSources(rows, (file) =>
    readOptionalRetainedRunText(parent, file, bundle),
  );
  // Only engine-written proof is inherited, whatever schema the child's own ledger has.
  const ledger = { schemaVersion: 2 as const, criteria: [...rows] };
  return qualifyAcceptanceProofSources(ledger, documents, {
    headSha,
    uncommittedOutput: Boolean(parent.engineState?.evalExperiment?.blind),
  }).criteria;
}

/**
 * The same check for verdicts a display read took from a parent run. When it fails, the inherited
 * rows are withheld with the reason and the run's own rows stay.
 */
export async function qualifyInheritedProofSource(
  read: Pick<AcceptanceStatusRead, 'ledger' | 'error'>,
): Promise<void> {
  const inherited = read.ledger?.criteria.filter(({ inheritedFrom }) => inheritedFrom) ?? [];
  // One parent supplies every inherited row.
  const provenance = inherited[0]?.inheritedFrom;
  if (!read.ledger || !provenance) return;
  const own = read.ledger.criteria.filter(({ inheritedFrom }) => !inheritedFrom);
  try {
    const rows = await qualifyInheritedRows(inherited, provenance);
    read.ledger = { ...read.ledger, criteria: [...rows, ...own] };
  } catch (error) {
    const reason = `cannot check inherited proof source: ${(error as Error).message}`;
    console.warn(`[acceptance] ${reason}`);
    read.error = [read.error, reason].filter(Boolean).join('\n');
    read.ledger = own.length ? { ...read.ledger, criteria: own } : null;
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
  const documents = await readTaskProofSources(io, taskDir, [row]);
  return acceptanceRowSourceIssue(ledger, row, documents, runProofTarget(run)) !== undefined;
}
