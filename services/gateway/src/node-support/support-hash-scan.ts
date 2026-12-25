import { setImmediate as nextTurn } from 'node:timers/promises';

import type { Run } from '@farmslot/protocol';
import { legacyRemoteFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { isRecord } from '@farmslot/protocol/recipe';

import { runChangeStamp } from '../resources/run-changes.js';

export function isHistoricalRun(record: unknown): boolean {
  return (
    isRecord(record) &&
    (record.readOnly === true || record.conversionStatus === 'unconvertible-historical')
  );
}

interface SupportPathMatcher {
  roots: string[];
  pattern: RegExp;
}

function supportPathMatcher(supportRoot?: string): SupportPathMatcher {
  const roots = [
    legacyRemoteFarmPaths().code.support.slice(1),
    ...(supportRoot ? [supportRoot] : []),
  ];
  return {
    roots,
    pattern: new RegExp(
      `(?:${roots.map((root) => root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})/([a-f0-9]{64})(?=$|[\\s/"'\\\\])`,
      'g',
    ),
  };
}

/** Historical outputs can refer to an older bundle than the slot now selects. */
function supportHashes(value: unknown, { roots, pattern }: SupportPathMatcher): Set<string> {
  const hashes = new Set<string>();
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      // Both forms need 64 characters, and a path match needs its root: most strings stop here.
      if (value.length < 64) return;
      if (value.length === 64 && /^[a-f0-9]{64}$/.test(value)) hashes.add(value);
      else if (roots.some((root) => value.includes(root)))
        // matchAll iterates a copy, so the shared pattern's lastIndex never carries between strings.
        for (const match of value.matchAll(pattern)) hashes.add(match[1]);
    } else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === 'object') Object.values(value).forEach(visit);
  };
  visit(value);
  return hashes;
}

interface RunSupportHashScan {
  /** The record that was read: a load, archive read or disk read gives a new object. */
  run: Run;
  stamp: string;
  /** `performance.now()` before the scan. */
  scannedAt: number;
  hashes: Set<string>;
}

/**
 * A scan is reused for at most this long, even if the run's stamp never changes: a writer that
 * skips the stamp then leaves a referenced bundle unretained for one window, not for good.
 */
export const RUN_SUPPORT_SCAN_MAX_AGE_MS = 5 * 60_000;
/** Support patterns whose scans are kept; the least recently used one goes first. */
export const RUN_SUPPORT_SCAN_PATTERNS = 8;
/** A sliced scan also refreshes scans this close to that age, so none expires right after it. */
const SCAN_REFRESH_AHEAD_MS = 60_000;
/** How long a sliced scan holds the event loop before it yields. */
const SCAN_SLICE_MS = 8;

/** Each support pattern's last scan of each run, kept until the run changes or leaves the list. */
const runSupportHashScans = new Map<string, Map<string, RunSupportHashScan>>();

/**
 * Most recently used last: a retired root's scans, and the records they hold, go once
 * RUN_SUPPORT_SCAN_PATTERNS more recent patterns are in use.
 */
function scansFor({ pattern }: SupportPathMatcher): Map<string, RunSupportHashScan> {
  const scans = runSupportHashScans.get(pattern.source) ?? new Map<string, RunSupportHashScan>();
  runSupportHashScans.delete(pattern.source);
  runSupportHashScans.set(pattern.source, scans);
  for (const source of runSupportHashScans.keys()) {
    if (runSupportHashScans.size <= RUN_SUPPORT_SCAN_PATTERNS) break;
    runSupportHashScans.delete(source);
  }
  return scans;
}

const isScanned = (run: Run): boolean => !run.archivedAt && !isHistoricalRun(run);

/**
 * A run is scanned again when its record object or its change stamp differs from the last scan
 * (resources/run-changes.ts), or when that scan is maxAgeMs old: a stale entry would let retention prune a referenced bundle.
 */
function currentScan(
  scans: Map<string, RunSupportHashScan>,
  run: Run,
  matcher: SupportPathMatcher,
  maxAgeMs: number,
): RunSupportHashScan {
  // Monotonic: a wall-clock step back must not stretch the age bound.
  const now = performance.now();
  const stamp = runChangeStamp(run);
  const last = scans.get(run.id);
  if (last?.run === run && last.stamp === stamp && now - last.scannedAt < maxAgeMs) return last;
  const scan = { run, stamp, scannedAt: now, hashes: supportHashes(run, matcher) };
  scans.set(run.id, scan);
  return scan;
}

/**
 * Scan runs ahead of `referencedNodeSupportHashes`, yielding between slices. That synchronous
 * call then rescans only the runs that changed or expired while this one yielded.
 */
export async function scanNodeSupportHashes(
  runs: readonly Run[],
  supportRoot?: string,
): Promise<void> {
  const matcher = supportPathMatcher(supportRoot);
  const scans = scansFor(matcher);
  const maxAgeMs = RUN_SUPPORT_SCAN_MAX_AGE_MS - SCAN_REFRESH_AHEAD_MS;
  let sliceStart = performance.now();
  for (const run of runs) {
    if (isScanned(run)) currentScan(scans, run, matcher, maxAgeMs);
    if (performance.now() - sliceStart < SCAN_SLICE_MS) continue;
    await nextTurn();
    sliceStart = performance.now();
  }
}

/** Every hash the runs reference or, with `among`, those of its hashes that they reference. */
export function referencedNodeSupportHashes(
  runs: readonly Run[],
  supportRoot?: string,
  among?: readonly string[],
): string[] {
  // Built once per call: the scan reaches every string of every changed run record.
  const matcher = supportPathMatcher(supportRoot);
  const scans = scansFor(matcher);
  const hashes = new Set<string>();
  const listed = new Set<string>();
  for (const run of runs) {
    if (!isScanned(run)) continue;
    listed.add(run.id);
    const scan = currentScan(scans, run, matcher, RUN_SUPPORT_SCAN_MAX_AGE_MS);
    if (among) {
      for (const hash of among) if (scan.hashes.has(hash)) hashes.add(hash);
    } else for (const hash of scan.hashes) hashes.add(hash);
  }
  for (const id of scans.keys()) if (!listed.has(id)) scans.delete(id);
  return [...hashes];
}
