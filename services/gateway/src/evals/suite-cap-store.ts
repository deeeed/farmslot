// eval-suite-cap-store.ts — Durable eval matrix concurrency caps
import { readFile, writeFile } from 'node:fs/promises';

import {
  type EvalSuiteCapSummary,
  type EvalSuiteCapUpdateParams,
  isTerminalRunStatus,
  type QueueItem,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { isolatedTestPath } from '../core/isolated-test-path.js';
import { getAllRuns } from '../runs/store.js';

const DEFAULT_EVAL_SUITE_CAP = 1;

interface EvalSuiteCapRecord {
  capGroupId: string;
  suiteId?: string;
  cap: number;
  paused?: boolean;
  updatedAt: string;
}

function shouldUseIsolatedEvalCapStore(env: NodeJS.ProcessEnv, argv: readonly string[]): boolean {
  if (env.FARMSLOT_TEST_TMP === '1' || env.NODE_TEST_CONTEXT) return true;
  return argv.some((arg) => /(?:^|[/\\])[^/\\]+\.test\.(?:ts|tsx|js|mjs|cjs)$/.test(arg));
}

function resolveEvalCapFile(): string {
  const paths = currentFarmPaths('gateway');
  if (
    paths.layout === 'legacy' &&
    !paths.envOverrides.includes('FARMSLOT_EVAL_SUITE_CAP_FILE') &&
    shouldUseIsolatedEvalCapStore(process.env, process.argv)
  ) {
    return isolatedTestPath('farmslot-test-eval-suite-caps', '.json');
  }
  return paths.state.evalCaps;
}

function CAP_FILE(): string {
  return resolveEvalCapFile();
}
const caps = new Map<string, EvalSuiteCapRecord>();

function normalizeCapGroupId(capGroupId: string): string {
  const normalized = capGroupId.trim();
  if (!normalized) throw new Error('capGroupId is required');
  return normalized;
}

function normalizeCap(cap: number): number {
  if (!Number.isFinite(cap)) throw new Error('cap must be a finite number');
  return Math.max(1, Math.floor(cap));
}

let capWrites: Promise<void> = Promise.resolve();

/** One write at a time, so a cap change and a pause never interleave in the file. */
function persistEvalSuiteCaps(): Promise<void> {
  const write = () => writeFile(CAP_FILE(), JSON.stringify([...caps.values()], null, 2), 'utf-8');
  capWrites = capWrites.then(write, write);
  return capWrites;
}

export async function loadEvalSuiteCaps(): Promise<void> {
  caps.clear();
  try {
    const raw = await readFile(CAP_FILE(), 'utf-8');
    const records = JSON.parse(raw) as EvalSuiteCapRecord[];
    for (const record of records) {
      if (!record?.capGroupId) continue;
      caps.set(record.capGroupId, {
        capGroupId: record.capGroupId,
        suiteId: record.suiteId,
        cap: normalizeCap(record.cap),
        ...(record.paused === true ? { paused: true } : {}),
        updatedAt: record.updatedAt ?? new Date().toISOString(),
      });
    }
    console.log(`[eval-cap] loaded ${caps.size} suite cap records`);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      console.warn(`[eval-cap] failed to load cap store: ${(err as Error).message}`);
    }
  }
}

export function getEvalSuiteCap(capGroupId: string): number {
  return caps.get(normalizeCapGroupId(capGroupId))?.cap ?? DEFAULT_EVAL_SUITE_CAP;
}

export function isEvalSuitePaused(capGroupId: string): boolean {
  return caps.get(normalizeCapGroupId(capGroupId))?.paused === true;
}

async function patchEvalSuiteCap(
  capGroupId: string,
  patch: Pick<Partial<EvalSuiteCapRecord>, 'cap' | 'paused' | 'suiteId'>,
): Promise<void> {
  const id = normalizeCapGroupId(capGroupId);
  const stored = caps.get(id);
  const paused = patch.paused ?? stored?.paused;
  caps.set(id, {
    capGroupId: id,
    suiteId: patch.suiteId?.trim() || stored?.suiteId,
    cap: patch.cap === undefined ? getEvalSuiteCap(id) : normalizeCap(patch.cap),
    ...(paused ? { paused } : {}),
    updatedAt: new Date().toISOString(),
  });
  await persistEvalSuiteCaps();
}

export function setEvalSuiteCap(capGroupId: string, cap: number, suiteId?: string): Promise<void> {
  return patchEvalSuiteCap(capGroupId, { cap, suiteId });
}

/** Changes only the fields the request carries. */
export async function updateEvalSuiteCap(params: EvalSuiteCapUpdateParams): Promise<void> {
  const { capGroupId, cap, paused, suiteId } = params;
  if (cap === undefined && paused === undefined) throw new Error('cap or paused is required');
  if (paused !== undefined && typeof paused !== 'boolean')
    throw new Error('paused must be true or false');
  await patchEvalSuiteCap(capGroupId, { cap, paused, suiteId });
}

/** Usage of every group in `groupIds`, from one pass over the runs and one over the queue. */
function summarizeCapGroups(
  groupIds: Iterable<string>,
  queuedItems: readonly QueueItem[],
): EvalSuiteCapSummary[] {
  const groups = new Map<string, EvalSuiteCapSummary>();
  for (const capGroupId of groupIds) {
    groups.set(capGroupId, {
      capGroupId,
      suiteId: caps.get(capGroupId)?.suiteId,
      cap: getEvalSuiteCap(capGroupId),
      active: 0,
      dispatching: 0,
      queued: 0,
      total: 0,
      paused: isEvalSuitePaused(capGroupId),
    });
  }
  if (!groups.size) return [];
  // The run's tag decides, so a trial started outside the queue holds its place in the cap too.
  for (const run of getAllRuns()) {
    const group = groups.get(run.engineState?.evalExperiment?.capGroupId?.trim() ?? '');
    if (group && !isTerminalRunStatus(run.status)) group.active += 1;
  }
  for (const item of queuedItems) {
    const group = groups.get(item.evalCell?.capGroupId.trim() ?? '');
    if (!group) continue;
    // Older queue files may predate suiteId persistence; usage remains valid
    // with an undefined suiteId because capGroupId is the scheduling key.
    group.suiteId ??= item.evalCell?.suiteId;
    if (item.status === 'dispatching') group.dispatching += 1;
    else if (item.status === 'queued') group.queued += 1;
  }
  for (const group of groups.values())
    group.total = group.active + group.dispatching + group.queued;
  return [...groups.values()];
}

export function evalSuiteCapUsage(
  capGroupId: string,
  queuedItems: readonly QueueItem[],
): EvalSuiteCapSummary {
  return summarizeCapGroups([normalizeCapGroupId(capGroupId)], queuedItems)[0];
}

/** The groups an operator can pause or resume: those with cells in the queue, and paused ones. */
export function listEvalCapGroups(queuedItems: readonly QueueItem[]): EvalSuiteCapSummary[] {
  const ids = new Set<string>();
  for (const item of queuedItems)
    if (item.evalCell && (item.status === 'queued' || item.status === 'dispatching'))
      ids.add(item.evalCell.capGroupId.trim());
  for (const record of caps.values()) if (record.paused) ids.add(record.capGroupId);
  const groups = summarizeCapGroups([...ids].sort(), queuedItems);
  listedActive.clear();
  for (const group of groups) listedActive.set(group.capGroupId, group.active);
  return groups;
}

/** Running trials per group as `listEvalCapGroups` last reported them. */
const listedActive = new Map<string, number>();

/** Whether a listed group's running count moved since; true once per change. */
export function listedCountChanged(usage: EvalSuiteCapSummary): boolean {
  const listed = listedActive.get(usage.capGroupId);
  if (listed === undefined || listed === usage.active) return false;
  listedActive.set(usage.capGroupId, usage.active);
  return true;
}
