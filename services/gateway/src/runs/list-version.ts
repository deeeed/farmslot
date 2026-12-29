// runs/list-version.ts — run.list rows, version lists and catch-up pages (ADR-071 Amendment 1)
import { createHash } from 'node:crypto';

import {
  evalTrialSetup,
  operatorRunView,
  type Run,
  type RunListRow,
  runListRow,
  runListSummaryRow,
  type RunListVersion,
  type RunListViewMode,
  trimRunForList,
} from '@farmslot/protocol';
import { canonicalResourceJson } from '@farmslot/protocol/client-cache';

import {
  awaitedEvalRunDisplay,
  evalRunDisplayRead,
  withEvalRunDisplay,
} from '../evals/run-display.js';
import { runChangeStamp } from '../resources/run-changes.js';

import { beginColdPeek, endColdPeek } from './store/cold-values.js';

/** A catch-up page stops before the row that would take it past this many UTF-8 JSON bytes. */
export const RUN_LIST_PAGE_MAX_BYTES = 2 * 1024 * 1024;
/** Summary catch-up pages stay below the 512 KiB large-RPC response threshold. */
export const RUN_LIST_SUMMARY_PAGE_MAX_BYTES = 384 * 1024;

interface ListedRun {
  /** The run's resource revision and `updatedAt` when the row was derived. */
  stamp: string;
  version: string;
  /** The row run.list serves. Every request shares this object: readers must not change it. */
  row: RunListRow;
  /** UTF-8 bytes of the row's JSON, which the catch-up page cap counts. */
  bytes: number;
  /** Lazily derived compact summary row (`view: 'summary'`), shared across requests. */
  summaryRow?: RunListRow;
  /** UTF-8 bytes of `summaryRow`'s JSON. */
  summaryBytes?: number;
  /** The eval display this row was derived without; the row is derived again once it is read. */
  awaitedDisplay?: string;
}

/** A run's served row, its size and its version are derived once per change, not once per read. */
const listed = new Map<string, ListedRun>();

/**
 * sha256 of the row's canonical JSON: the same digest as the protocol's `runListVersion`, but for an
 * eval trial. Its version covers the setup its row carries, so a row kept from before is read again.
 */
function rowVersion(run: Run): string {
  const row = trimRunForList(run);
  const setup = run.engineState?.evalExperiment && evalTrialSetup(run);
  return createHash('sha256')
    .update(canonicalResourceJson(setup ? { ...row, evalSetup: setup } : row))
    .digest('hex');
}

/** A run's list row, size and version, derived only when the run changed since the last ones. */
function listedRun(run: Run): ListedRun {
  const stamp = runChangeStamp(run);
  const known = listed.get(run.id);
  const current = known?.stamp === stamp;
  if (current && !(known.awaitedDisplay && evalRunDisplayRead(known.awaitedDisplay))) return known;
  beginColdPeek();
  try {
    const served = withEvalRunDisplay(operatorRunView(run));
    const row = runListRow(served);
    const derived: ListedRun = {
      stamp,
      version: rowVersion(served),
      row,
      bytes: Buffer.byteLength(JSON.stringify(row)),
      awaitedDisplay: awaitedEvalRunDisplay(run),
    };
    listed.set(run.id, derived);
    return derived;
  } finally {
    endColdPeek();
  }
}

/** The version of a run's list row. */
export function runListVersion(run: Run): string {
  return listedRun(run).version;
}

/** The row run.list serves for a run. The object is shared between requests: do not change it. */
export function servedRunListRow(run: Run, view: RunListViewMode = 'full'): RunListRow {
  const entry = listedRun(run);
  if (view !== 'summary') return entry.row;
  if (!entry.summaryRow) {
    beginColdPeek();
    try {
      entry.summaryRow = runListSummaryRow(withEvalRunDisplay(operatorRunView(run)));
    } finally {
      endColdPeek();
    }
    entry.summaryBytes = Buffer.byteLength(JSON.stringify(entry.summaryRow));
  }
  return entry.summaryRow;
}

/** Drop a run's row and version. The run store calls this when the run leaves the live set. */
export function forgetRunListRow(id: string): void {
  listed.delete(id);
}

/** Whether the memo holds a row for `id`. For tests. */
export function runListRowHeld(id: string): boolean {
  return listed.has(id);
}

/**
 * Derive every live run's row and version after startup, one run per macrotask, so the first
 * read after a restart finds them ready instead of deriving all of them in one turn. A run that
 * left the live store while the warm-up waited is skipped: its row must not come back.
 */
export async function warmRunListVersions(
  liveRuns: () => readonly Run[],
  liveRun: (id: string) => Run | undefined,
): Promise<void> {
  for (const { id } of liveRuns()) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    const run = liveRun(id);
    if (run) runListVersion(run);
  }
}

/** Every live run's version, in the order the store holds them. */
export function runListVersions(runs: readonly Run[]): RunListVersion[] {
  const versions = runs.map((run) => ({ id: run.id, version: runListVersion(run) }));
  // Rows of deleted or archived runs leave the map once the live set no longer has them.
  if (listed.size > runs.length) {
    const live = new Set(runs.map((run) => run.id));
    for (const id of listed.keys()) if (!live.has(id)) listed.delete(id);
  }
  return versions;
}

/**
 * One catch-up page: rows in the order asked. The page stops before the row that would take
 * it past the byte cap, but its first row is always served, so an oversized row goes alone.
 * Rows, their sizes and their versions come from the same per-change memo as the versions list.
 */
export function runListIdsPage(
  runs: readonly Run[],
  view: RunListViewMode = 'full',
): {
  runs: RunListRow[];
  versions: RunListVersion[];
} {
  const page: RunListRow[] = [];
  const pageVersions: RunListVersion[] = [];
  const maxBytes = view === 'summary' ? RUN_LIST_SUMMARY_PAGE_MAX_BYTES : RUN_LIST_PAGE_MAX_BYTES;
  let bytes = 0;
  for (const run of runs) {
    const entry = listedRun(run);
    const row = view === 'summary' ? servedRunListRow(run, 'summary') : entry.row;
    const rowBytes = view === 'summary' ? (entry.summaryBytes ?? entry.bytes) : entry.bytes;
    bytes += rowBytes;
    if (page.length > 0 && bytes > maxBytes) break;
    page.push(row);
    pageVersions.push({ id: row.id, version: entry.version });
  }
  return { runs: page, versions: pageVersions };
}
