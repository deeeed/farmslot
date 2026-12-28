/**
 * Names the subscription account behind session usage while the usage arrives, because the seat a
 * session or run is bound to can change later. Only opaque references are kept. Whatever cannot be
 * established is left unattributed.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type AccountUsageCounters,
  type AccountUsageSegment,
  extendAccountUsage,
  isTerminalRunStatus,
  type LiveSessionUsage,
  type NativeSessionInfo,
  normalizeRunner,
  primaryRoleForFlow,
  type Run,
  type RunnerSessionUsage,
} from '@farmslot/protocol';

import { writeAtomicJSON } from '../core/atomic-json.js';
import { isLocal } from '../core/locality.js';
import { readMachinePoolSnapshot } from '../fleet/machine-pool-snapshot.js';
import { slotMachine } from '../fleet/slot-storage.js';
import { localCodexCliUsesLb } from '../llm/auth-preflight.js';
import { accountRefOrNull } from '../runners/account-refs.js';
import { AMBIENT_ACCOUNT_LABEL } from '../runners/provider-accounts.js';
import { getRunnerDefinition, isKnownRunner } from '../runners/registry.js';
import { getSeatIdentitiesByLabel } from '../runners/seat-identity-cache.js';
import { resolveUsageBilling } from '../runners/usage-billing.js';

import { analyticsDir } from './analytics-sink.js';

const count = (value: number | null | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

/** The account a seat is signed in to now, or null when that is not known for certain. */
function seatAccountRef(
  machine: string,
  runner: string,
  label: string,
  model: string | null | undefined,
): string | null {
  const id = normalizeRunner(runner);
  if (resolveUsageBilling(id, model) !== 'subscription') return null;
  if (
    label === AMBIENT_ACCOUNT_LABEL &&
    isKnownRunner(id) &&
    getRunnerDefinition(id).hostLoginMayRoute &&
    (!isLocal(undefined, machine) || localCodexCliUsesLb())
  )
    return null;
  const identity = getSeatIdentitiesByLabel(machine, id).get(label)?.[0];
  return identity ? accountRefOrNull(identity) : null;
}

export function liveUsageCounters(live: LiveSessionUsage): AccountUsageCounters {
  return {
    inputTokens: count(live.inputTokens),
    outputTokens: count(live.outputTokens),
    cacheReadTokens: count(live.cacheReadTokens),
    cacheWriteTokens: count(live.cacheWriteTokens),
    reasoningTokens: count(live.reasoningTokens),
    totalTokens: count(live.totalTokens),
    costUsd: live.costUsd,
  };
}

function receiptCounters(receipt: RunnerSessionUsage): AccountUsageCounters {
  const parts = {
    inputTokens: count(receipt.inputTokens),
    outputTokens: count(receipt.outputTokens),
    cacheReadTokens: count(receipt.cacheRead),
    cacheWriteTokens: count(receipt.cacheCreation),
    reasoningTokens: count(receipt.reasoningOutputTokens),
  };
  return {
    ...parts,
    totalTokens:
      count(receipt.totalTokens) ||
      parts.inputTokens + parts.outputTokens + parts.cacheReadTokens + parts.cacheWriteTokens,
    costUsd: receipt.costUsd ?? null,
  };
}

// ─── Pipeline runs: segments live on the run ───

interface RunSession {
  runner?: string | null;
  model?: string | null;
  role?: string;
  runnerSessionId?: string | null;
  nativeSessionId?: string | null;
  contextIds?: readonly string[];
}

function runSessionAccountRef(run: Run, session: RunSession): string | null {
  const runner = session.runner ?? run.metrics.runner;
  if (!runner) return null;
  const binding = run.agentContexts?.find(
    ({ id, runnerSessionId, nativeSession }) =>
      session.contextIds?.includes(id) ||
      Boolean(session.runnerSessionId && runnerSessionId === session.runnerSessionId) ||
      Boolean(session.nativeSessionId && nativeSession?.sessionId === session.nativeSessionId),
  )?.nativeSession;
  const primary = !session.role || session.role === primaryRoleForFlow(run.flowType);
  const label = binding
    ? (binding.profile?.profileId ?? binding.accountLabel ?? AMBIENT_ACCOUNT_LABEL)
    : primary
      ? run.metrics.providerAccountLabel?.trim()
      : undefined;
  if (!label) return null;
  const node = binding?.executionNodeId;
  const machine =
    node && node !== 'local' ? node : run.slotId ? slotMachine(run.slotId) : undefined;
  if (!machine) return null;
  return seatAccountRef(machine, runner, label, session.model ?? run.metrics.model);
}

/** A receipt read this long after its run ended no longer shows which account it ran on. */
const RECENTLY_ENDED_MS = 10 * 60_000;

function extendedRunUsage(
  run: Run,
  session: RunSession,
  key: string,
  counters: AccountUsageCounters,
  previousKey = key,
): Run['accountUsage'] {
  const ended = run.completedAt ? Date.parse(run.completedAt) : NaN;
  const settled = isTerminalRunStatus(run.status) && !(Date.now() - ended < RECENTLY_ENDED_MS);
  // An account switch before the first reading leaves the session's start unknown.
  const switched = run.providerFallbacks?.some(({ outcome }) => outcome === 'auto_switched');
  const { [previousKey]: earlier, ...others } = run.accountUsage ?? {};
  return {
    ...others,
    [key]: extendAccountUsage(
      earlier ?? run.accountUsage?.[key],
      settled ? null : runSessionAccountRef(run, session),
      counters,
      !switched,
    ),
  };
}

export function accountUsageForLive(
  run: Run,
  live: LiveSessionUsage,
  previousKey?: string,
): Pick<Run, 'accountUsage'> {
  if (!live.available) return {};
  const session = { ...live, ...(live.contextId ? { contextIds: [live.contextId] } : {}) };
  return {
    accountUsage: extendedRunUsage(
      run,
      session,
      live.sessionKey,
      liveUsageCounters(live),
      previousKey,
    ),
  };
}

export function accountUsageForReceipt(
  run: Run,
  receipt: RunnerSessionUsage,
  key: string | null,
): Pick<Run, 'accountUsage'> {
  if (!key || receipt.source === 'unavailable' || receipt.error) return {};
  const session = { ...receipt, nativeSessionId: receipt.nativeSession?.sessionId };
  return { accountUsage: extendedRunUsage(run, session, key, receiptCounters(receipt)) };
}

// ─── Native chats: segments live beside the analytics sink ───

interface TrackedSession {
  segments: AccountUsageSegment[];
  updatedAt: number;
}

interface TrackerFile {
  version: 1;
  /** Sessions started before this were not watched from their first turn. */
  trackingSince: number;
  sessions: Record<string, TrackedSession>;
}

const SAVE_DELAY_MS = 5_000;
/** Longer than the longest comparison window, so a re-recorded close keeps its attribution. */
const RETENTION_MS = 200 * 86_400_000;

let tracker: Promise<TrackerFile> | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let saving: Promise<void> = Promise.resolve();

const trackerFile = () => path.join(analyticsDir(), 'account-attribution.json');

async function loadTracker(trackingSince: number): Promise<TrackerFile> {
  let text: string;
  try {
    text = await readFile(trackerFile(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { version: 1, trackingSince, sessions: {} };
  }
  const data = JSON.parse(text) as TrackerFile;
  if (data.version !== 1 || !data.sessions) throw new Error('Unreadable account attribution file');
  return data;
}

function loadedTracker(): Promise<TrackerFile> {
  const trackingSince = Date.now();
  tracker ??= loadTracker(trackingSince).catch((error: unknown) => {
    // Attribution is advisory: a damaged file costs names, never the usage itself. Tracking
    // starts over, so sessions already running stay unattributed.
    console.warn(
      `[analytics] account attribution restarted: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { version: 1, trackingSince, sessions: {} };
  });
  return tracker;
}

/** Start watching: sessions started from now on are seen from their first turn. */
export async function startAccountAttribution(): Promise<void> {
  await loadedTracker();
}

/** Write pending attribution now. */
export async function flushAccountAttribution(): Promise<void> {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  const data = await loadedTracker();
  const oldest = Date.now() - RETENTION_MS;
  for (const [key, { updatedAt }] of Object.entries(data.sessions))
    if (updatedAt < oldest) delete data.sessions[key];
  // Writes run one at a time; a failed one was reported to its own caller.
  const write = () => writeAtomicJSON(trackerFile(), data);
  saving = saving.then(write, write);
  await saving;
}

function scheduleSave(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    flushAccountAttribution().catch((error: unknown) => {
      console.warn(
        `[analytics] account attribution not saved: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }, SAVE_DELAY_MS);
  saveTimer.unref();
}

export type AttributedSession = Pick<
  NativeSessionInfo,
  | 'id'
  | 'runner'
  | 'profileId'
  | 'model'
  | 'observedModel'
  | 'workerManaged'
  | 'liveUsage'
  | 'startedAt'
  | 'customEnvironment'
>;

/**
 * Record a native chat's cumulative usage against the account it runs on now, and return its
 * segments. Call it on every observed change, and on both sides of a profile switch.
 */
export async function noteNativeAccountUsage(
  executionNodeId: string,
  session: AttributedSession,
): Promise<AccountUsageSegment[] | undefined> {
  const live = session.liveUsage;
  if (session.workerManaged) return undefined;
  const data = await loadedTracker();
  const key = JSON.stringify([executionNodeId, session.id]);
  const previous = data.sessions[key];
  if (!live?.available) return previous?.segments;
  const machine =
    executionNodeId === 'local'
      ? (readMachinePoolSnapshot().localMachines[0] ?? 'local')
      : executionNodeId;
  // Launch variables of a session can carry credentials of another account.
  const accountRef = session.customEnvironment
    ? null
    : seatAccountRef(
        machine,
        session.runner,
        session.profileId ?? AMBIENT_ACCOUNT_LABEL,
        live.model ?? session.observedModel ?? session.model,
      );
  const startedAt = session.startedAt ? Date.parse(session.startedAt) : NaN;
  const segments = extendAccountUsage(
    previous?.segments,
    accountRef,
    liveUsageCounters(live),
    startedAt >= data.trackingSince,
  );
  if (JSON.stringify(segments) === JSON.stringify(previous?.segments)) return segments;
  data.sessions[key] = { segments, updatedAt: Date.now() };
  scheduleSave();
  return segments;
}
