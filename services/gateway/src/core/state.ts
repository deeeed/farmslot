// core/state.ts — .farm-status.json state management
// TypeScript port of lib/slot-common.sh: update_farm_status

import { randomBytes } from 'node:crypto';
import { existsSync, type Stats } from 'node:fs';
import { type FileHandle, open, readFile, rename, rm, stat } from 'node:fs/promises';

import { deepFreeze } from '@farmslot/protocol';

import { assertSlotTakesFarmWork } from '../fleet/registered-machines.js';
import { assertStatusFileWritable, resolveStatusFilePath } from '../projects/repo-root.js';

import { assertCleanupCurrent, withoutCleanupSignal } from './cleanup-scope.js';
import { farmslotRoot, readJsonFile } from './config.js';
import {
  type FarmStatusFile,
  type FarmStatusSlotRow,
  type FarmStatusSlotUpdate,
  slotRowField,
} from './slot-status-row.js';

export { sameSlotField } from './same-slot-field.js';
export type { FarmStatusFile, FarmStatusSlotRow, FarmStatusSlotUpdate } from './slot-status-row.js';
export { slotRowField, snapshotSlotFields } from './slot-status-row.js';

const statusFile = resolveStatusFilePath(farmslotRoot());

/** Called with the slotId whenever resetSlot runs (higher layers register cleanups). */
const slotResetListeners: Array<(slotId: string) => void> = [];

export function onSlotReset(listener: (slotId: string) => void): void {
  slotResetListeners.push(listener);
}

// Serialize read-modify-write so concurrent updates to different slots don't stomp each other.
let writeChain: Promise<void> = Promise.resolve();
const statusCommitListeners: Array<(snapshot: unknown) => void> = [];

/** Synchronous cache invalidation/publication after the atomic file commit. */
export function onStatusCommit(listener: (snapshot: unknown) => void): void {
  statusCommitListeners.push(listener);
}

/** The stat of a status file version; any outside replace or edit changes it. */
export interface StatusFileStamp {
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}
export function statusFileStamp(stats: Stats): StatusFileStamp {
  return { ino: stats.ino, size: stats.size, mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs };
}
/** The last status text this gateway committed, and the stamp of the file it renamed into place. */
let committedStatus: { text: string; stamp: StatusFileStamp; rows?: SlotRows } | undefined;
/**
 * The committed status text while the status file is still that commit, else undefined. A file
 * replaced or edited after the commit has another stamp, so readers read it rather than serve an
 * older snapshot.
 */
export function committedStatusText(current: StatusFileStamp): string | undefined {
  return matchingCommittedStatus(current)?.text;
}

function matchingCommittedStatus(current: StatusFileStamp) {
  const committed = committedStatus;
  if (!committed) return undefined;
  const { stamp } = committed;
  return stamp.ino === current.ino &&
    stamp.size === current.size &&
    stamp.mtimeMs === current.mtimeMs &&
    stamp.ctimeMs === current.ctimeMs
    ? committed
    : undefined;
}

async function atomicWriteStatus(data: unknown): Promise<void> {
  assertCleanupCurrent();
  assertStatusFileWritable(statusFile);
  const tmp = `${statusFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const text = JSON.stringify(data, null, 2) + '\n';
  let handle: FileHandle | undefined;
  try {
    handle = await open(tmp, 'w');
    await handle.writeFile(text);
    const written = await handle.stat();
    assertCleanupCurrent();
    await rename(tmp, statusFile);
    // Stat the inode this write renamed into place, not the path, so an outside replace after the
    // rename is not mistaken for this commit. An outside edit of this inode in between shows as a
    // new size or mtime: then nothing is cached and readers read the file.
    const committed = await handle.stat();
    committedStatus =
      committed.size === written.size && committed.mtimeMs === written.mtimeMs
        ? { text, stamp: statusFileStamp(committed) }
        : undefined;
  } catch (error) {
    try {
      await handle?.close();
      await rm(tmp, { force: true });
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'Status write and temporary-file cleanup failed',
      );
    }
    throw error;
  }
  await handle.close();
  for (const listener of statusCommitListeners) withoutCleanupSignal(() => listener(data));
}

// ─── Broadcast hook ───
// Registered by server.ts so every updateSlotStatus triggers a fleet broadcast. Each broadcast
// re-reads the status file and sends the whole fleet to every client, so writes are coalesced
// (a release sets several fields in a row) and broadcasts are rate-limited. Unlike a debounce,
// steady writes never postpone the broadcast indefinitely.
let onSlotUpdated: (() => void) | null = null;

export interface SlotUpdateSchedule {
  /** Wait after the first write so the writer's burst lands in one broadcast. */
  coalesceMs: number;
  /** Minimum time between two broadcasts. */
  minIntervalMs: number;
  /** Monotonic milliseconds; a wall-clock step must not stall or rush broadcasts. */
  now?: () => number;
}

/** Calls `fire` at most once per `minIntervalMs`, `coalesceMs` after the first pending trigger. */
export function createSlotUpdateScheduler(
  fire: () => void,
  { coalesceMs, minIntervalMs, now: clock = () => performance.now() }: SlotUpdateSchedule,
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pendingSince: number | undefined;
  let lastFired = -Infinity;
  return () => {
    const now = clock();
    pendingSince ??= now;
    // The deadline is fixed by the first pending write, so later writes re-arm the timer without
    // postponing it, and a timer that never ran (a test's mocked clock) is replaced.
    const due = Math.max(pendingSince + coalesceMs, lastFired + minIntervalMs);
    if (timer) clearTimeout(timer);
    timer = withoutCleanupSignal(() =>
      setTimeout(
        () => {
          timer = null;
          pendingSince = undefined;
          lastFired = clock();
          fire();
        },
        Math.max(0, due - now),
      ),
    );
  };
}

const scheduleSlotUpdate = createSlotUpdateScheduler(() => onSlotUpdated?.(), {
  coalesceMs: 50,
  minIntervalMs: 250,
});

function triggerSlotUpdateHook(): void {
  // No listener, no timer: writes before server.ts registers the hook schedule nothing.
  if (onSlotUpdated) scheduleSlotUpdate();
}

export function setSlotUpdateHook(hook: () => void): void {
  onSlotUpdated = hook;
}

// ─── updateSlotStatus ───
// Update one or more fields on a slot in .farm-status.json.
// Mirrors bash update_farm_status() but supports multiple fields at once.

export async function updateSlotStatus(
  slotId: string,
  fields: FarmStatusSlotUpdate,
): Promise<void> {
  const next = writeChain.then(async () => {
    if (!existsSync(statusFile)) return;

    const content = await readFile(statusFile, 'utf-8');
    const data: FarmStatusFile = JSON.parse(content);

    const slots: FarmStatusSlotRow[] = data.slots ?? [];
    const slot = slots.find((s) => s.slot === slotId);
    if (!slot) return;

    Object.assign(slot, fields);

    await atomicWriteStatus(data);
    triggerSlotUpdateHook();
  });
  writeChain = next.catch(() => {}); // keep chain alive on error; re-throw to caller below
  await next;
}

// ─── updateSlotStatusIf ───
// Atomic compare-and-set: only apply `fields` if `predicate(currentSlot)`
// holds when the chain reaches us. Use this to avoid clobbering state that
// another writer set between our read and our write — e.g. dispatch flipping
// the slot to `busy` while a slow fetch finishes. Returns true if the write
// was applied, false otherwise.
export async function updateSlotStatusIf(
  slotId: string,
  predicate: (slot: Readonly<FarmStatusSlotRow>) => boolean,
  fields: FarmStatusSlotUpdate,
): Promise<boolean> {
  let applied = false;
  const next = writeChain.then(async () => {
    if (!existsSync(statusFile)) return;
    const content = await readFile(statusFile, 'utf-8');
    const data: FarmStatusFile = JSON.parse(content);
    const slots: FarmStatusSlotRow[] = data.slots ?? [];
    const slot = slots.find((s) => s.slot === slotId);
    if (!slot) return;
    if (!predicate(slot)) return;
    Object.assign(slot, fields);
    await atomicWriteStatus(data);
    triggerSlotUpdateHook();
    applied = true;
  });
  writeChain = next.catch(() => {});
  await next;
  return applied;
}

/**
 * Claim-type slot write: atomically applies `fields` when `predicate` passes
 * and bumps the slot ownership epoch in the same serialized write. The epoch
 * is the coordination token between claimers and teardowns — a teardown
 * captures it at entry and guards its later writes on it, so a successful
 * rival claim aborts the remainder of an in-flight teardown instead of being
 * clobbered by it. Returns the new epoch on success.
 */
/** The ownership epoch a successful claim of this slot row advances to. */
export function nextSlotEpoch(slot: Readonly<FarmStatusSlotRow>): number {
  return (Number(slot.slot_epoch) || 0) + 1;
}

export async function claimSlotStatusIf(
  slotId: string,
  /** `slots` is every row in the same serialized write, for machine-wide admission. */
  predicate: (
    slot: Readonly<FarmStatusSlotRow>,
    slots?: ReadonlyArray<Readonly<FarmStatusSlotRow>>,
  ) => boolean,
  fields: FarmStatusSlotUpdate,
): Promise<{ claimed: boolean; epoch: number | null }> {
  assertSlotTakesFarmWork(slotId);
  let claimed = false;
  let epoch: number | null = null;
  const next = writeChain.then(async () => {
    const data: FarmStatusFile = existsSync(statusFile)
      ? JSON.parse(await readFile(statusFile, 'utf-8'))
      : {};
    const slots: FarmStatusSlotRow[] = (data.slots = data.slots ?? []);
    let slot = slots.find((s) => s.slot === slotId);
    if (!slot) {
      // A missing row means NOTHING owns the slot: a freshly added pool entry
      // has no status until the first fleet refresh. Refusing here would
      // conflate "no state" with "mid-release" and make new slots permanently
      // unclaimable (teardown-type writers correctly stay no-ops on missing
      // rows — there is nothing to tear down). The claim creates the row it
      // claims.
      slot = { slot: slotId, slot_epoch: 0 };
      slots.push(slot);
    }
    if (slot.workspace_recovery || !predicate(slot, slots)) return;
    // A predecessor loses cleanup authority when this claim adopts a successor.
    // Keep active/uncertain teardown fences, and respect explicit cleanup writes.
    const clearCleanup =
      !('cleanup_run_id' in fields) &&
      hasSupersededSlotCleanup({ ...slot, current_run_id: fields.current_run_id });
    const nextEpoch = nextSlotEpoch(slot);
    Object.assign(slot, fields);
    if (clearCleanup) slot.cleanup_run_id = null;
    slot.slot_epoch = nextEpoch;
    await atomicWriteStatus(data);
    triggerSlotUpdateHook();
    claimed = true;
    epoch = nextEpoch;
  });
  writeChain = next.catch(() => {});
  await next;
  return { claimed, epoch };
}

/**
 * Teardown-entry CAS: atomically validates `predicate`, applies `fields`, and
 * returns the slot's CURRENT ownership epoch (no bump — only claims bump).
 * Release uses this so owner validation, the releasing marker, and epoch
 * capture happen in ONE serialized write: an owner sampled before unrelated
 * awaits can never be silently replaced by a rival claim's.
 */
export async function markSlotStatusIf(
  slotId: string,
  predicate: (slot: Readonly<FarmStatusSlotRow>) => boolean,
  fields: FarmStatusSlotUpdate,
): Promise<{ applied: boolean; epoch: number | null }> {
  let applied = false;
  let epoch: number | null = null;
  const next = writeChain.then(async () => {
    if (!existsSync(statusFile)) return;
    const content = await readFile(statusFile, 'utf-8');
    const data: FarmStatusFile = JSON.parse(content);
    const slots: FarmStatusSlotRow[] = data.slots ?? [];
    const slot = slots.find((s) => s.slot === slotId);
    if (!slot) return;
    if (!predicate(slot)) return;
    Object.assign(slot, fields);
    await atomicWriteStatus(data);
    triggerSlotUpdateHook();
    applied = true;
    epoch = Number(slot.slot_epoch) || 0;
  });
  writeChain = next.catch(() => {});
  await next;
  return { applied, epoch };
}

/**
 * Full status-file rewrite routed through the same write chain as every other
 * slot write, with the builder receiving the CURRENT file content inside the
 * chain — a snapshot taken before entering the chain would silently drop any
 * claim (owner + epoch bump) that landed in between.
 */
export async function rewriteStatusFile(
  builder: (current: FarmStatusFile | null) => unknown,
): Promise<void> {
  const next = writeChain.then(async () => {
    let current: FarmStatusFile | null = null;
    if (existsSync(statusFile)) {
      try {
        const parsed = JSON.parse(await readFile(statusFile, 'utf-8'));
        // Malformed-but-parseable shapes (slots as an object, null rows) must
        // not crash the rebuild that would repair them — normalize to a clean
        // row array or regenerate from live checks via null.
        const slots = Array.isArray(parsed?.slots)
          ? parsed.slots.filter((row: unknown) => row && typeof row === 'object')
          : null;
        current = slots ? { ...parsed, slots } : null;
      } catch {
        // A corrupt status file must not block the rebuild that repairs it —
        // the builder receives null and regenerates from live checks.
        current = null;
      }
    }
    await atomicWriteStatus(builder(current));
    triggerSlotUpdateHook();
  });
  writeChain = next.catch(() => {});
  await next;
}

// ─── readSlotField ───
// Read a single field from a slot in .farm-status.json.

export async function readSlotField<K extends keyof FarmStatusSlotRow>(
  slotId: string,
  field: K,
): Promise<FarmStatusSlotRow[K]>;
export async function readSlotField(slotId: string, field: string): Promise<unknown>;
export async function readSlotField(slotId: string, field: string): Promise<unknown> {
  return slotRowField(await readSlotRow(slotId), field);
}

// ─── Typed transition helpers ───
// Enforce valid lifecycle+phase+agent combos by construction.
// See docs/adr/022-slot-lifecycle-simplification.md for valid states.

type BusyPhase = 'preparing' | 'dispatching' | 'working' | 'releasing' | 'review-gate';

/**
 * Coordination token shared by the slot lifecycle protocol: release marks
 * this phase BEFORE any teardown side effect, and every claim-type writer
 * refuses a slot carrying it. Centralized so the writers cannot drift.
 */
export const SLOT_PHASE_RELEASING: BusyPhase = 'releasing';
type HeldPhase = 'ci-watch' | 'pr-watch' | 'occupied';

/**
 * When the releasing fence went up, as an ISO timestamp.
 *
 * The slot row carries `slot_epoch` but no clock, and the epoch cannot say how
 * long a fence has been standing. Without that, a release interrupted between
 * fencing the slot and finishing it strands the slot for good: the reconciler
 * skips a releasing slot, `resetSlot` refuses one, and `slotRelease` returns
 * `released: false` for one. This is what lets a bounded reclaim tell a
 * teardown in progress from one that died.
 */
export const SLOT_RELEASING_SINCE = 'releasing_since' as const;
export const SLOT_RELEASE_GATEWAY_INSTANCE = 'release_gateway_instance' as const;
const releaseGatewayInstance = randomBytes(16).toString('hex');

/** A live process keeps its fences; a restarted gateway can prove its predecessor's identity. */
export function currentReleaseGatewayInstance(): string {
  return releaseGatewayInstance;
}

/** Automatic retries cannot confirm a command whose stop was not observed. */
export const SLOT_CLEANUP_STOP_UNCONFIRMED = 'cleanup_stop_unconfirmed' as const;

/** Marks a terminal run's own cleanup fence (fenceRunSlotCleanup), apart from a release retry's. */
export const RUN_CLEANUP_TOKEN_PREFIX = 'run-cleanup:';

/** What a cancel's cleanup fence settles on: the replay hold, or a released slot. */
export type RunCleanupIntent = 'replay' | 'release';

/** A cancel's fence carries its intent in the token, so a restarted gateway can finish it. */
export function runCleanupToken(intent: RunCleanupIntent | undefined, id: string): string {
  return `${RUN_CLEANUP_TOKEN_PREFIX}${intent ? `${intent}:` : ''}${id}`;
}

/** The intent a run-cleanup token carries; undefined for done/failed fences and older tokens. */
export function runCleanupTokenIntent(token: unknown): RunCleanupIntent | undefined {
  if (typeof token !== 'string' || !token.startsWith(RUN_CLEANUP_TOKEN_PREFIX)) return undefined;
  const rest = token.slice(RUN_CLEANUP_TOKEN_PREFIX.length);
  if (rest.startsWith('replay:')) return 'replay';
  if (rest.startsWith('release:')) return 'release';
  return undefined;
}

/** The releasing fence, stamped so a stalled one can be told from a live one. */
export function slotReleasingFenceFields(now = new Date()): FarmStatusSlotUpdate {
  return {
    lifecycle: 'busy',
    phase: SLOT_PHASE_RELEASING,
    [SLOT_RELEASING_SINCE]: now.toISOString(),
    [SLOT_RELEASE_GATEWAY_INSTANCE]: releaseGatewayInstance,
  };
}

function slotResetFields(warm: boolean): FarmStatusSlotUpdate {
  return {
    lifecycle: 'ready',
    phase: null,
    held_reason: null,
    cleanup_release_token: null,
    cleanup_run_id: null,
    [SLOT_CLEANUP_STOP_UNCONFIRMED]: null,
    [SLOT_RELEASE_GATEWAY_INSTANCE]: null,
    [SLOT_RELEASING_SINCE]: null,
    agent: 'idle',
    warm,
    current_run_id: null,
    current_flow_type: null,
    current_ticket_or_pr: null,
    current_mode: null,
    current_family_id: null,
    current_lane: null,
    current_variant: null,
    agent_contexts: null,
    handoff_run_id: null,
    manual_reservation: null,
  };
}

/**
 * CAS'd variant of resetSlot for teardowns: applies the ready/idle reset only
 * while `predicate` still holds (release guards on its entry epoch), so a
 * rival claim landing mid-teardown is never clobbered by the final reset.
 * Listeners fire only when the reset was actually applied.
 */
export async function resetSlotIf(
  slotId: string,
  predicate: (slot: Readonly<FarmStatusSlotRow>) => boolean,
  warm = false,
  verifiedRecoveryId?: string,
): Promise<boolean> {
  const applied = await updateSlotStatusIf(
    slotId,
    (row) => {
      const { close_fence: closing, workspace_recovery: recovery } = row;
      // A close may still be changing the checkout; `reconcileCheckoutFence` clears a finished one.
      if (recovery) {
        if (
          !verifiedRecoveryId ||
          typeof recovery !== 'object' ||
          recovery === null ||
          !('id' in recovery) ||
          recovery.id !== verifiedRecoveryId
        )
          return false;
      }
      return !closing && predicate(row);
    },
    { ...slotResetFields(warm), ...(verifiedRecoveryId ? { workspace_recovery: null } : {}) },
  );
  if (applied) {
    for (const listener of slotResetListeners) listener(slotId);
  }
  return applied;
}

/**
 * Ownership-release fields for a terminal run whose slot carries a pending
 * foreign handoff reservation: the full ready/idle reset EXCEPT
 * `handoff_run_id`, which stays so the reserved run's final claim still
 * succeeds after its delivery landed.
 */
export function slotOwnershipReleaseFields(): FarmStatusSlotUpdate {
  const fields = { ...slotResetFields(false) };
  delete fields.handoff_run_id;
  return fields;
}

type SlotRows = Map<string, Readonly<FarmStatusSlotRow>>;

/** Share the keyed rows for one immutable status snapshot across its readers. */
const slotRowsBySnapshot = new WeakMap<readonly unknown[], SlotRows>();

/**
 * Single-snapshot row read: both fields of a multi-field check come from ONE
 * file read, so a writer landing between two readSlotField calls cannot show
 * a torn view (e.g. stale owner + fresh phase).
 */
export async function readSlotRow(slotId: string): Promise<Readonly<FarmStatusSlotRow> | null> {
  if (!existsSync(statusFile)) return null;
  const committed = matchingCommittedStatus(statusFileStamp(await stat(statusFile)));
  if (committed) {
    // A gateway-owned commit already has verified bytes. The generic JSON cache reparses
    // recent writes to cover external writers, even when those bytes have not changed.
    committed.rows ??= keyedSlotRows(deepFreeze(JSON.parse(committed.text)));
    return committed.rows.get(slotId) ?? null;
  }
  return keyedSlotRows(await readJsonFile(statusFile)).get(slotId) ?? null;
}

function keyedSlotRows(data: unknown): SlotRows {
  // A corrupt status file throws, as JSON.parse's untyped reads did: ownership checks must not
  // mistake it for an absent row.
  if (!isStatusRecord(data)) throw new TypeError(`${statusFile} is not a status object`);
  const slots = data.slots ?? [];
  if (!Array.isArray(slots)) throw new TypeError(`${statusFile} slots is not a list`);
  let keyed = slotRowsBySnapshot.get(slots);
  if (!keyed) {
    keyed = new Map();
    for (const row of slots) {
      if (!isStatusRecord(row))
        throw new TypeError(`${statusFile} has a slot row that is not an object`);
      if (typeof row.slot === 'string' && !keyed.has(row.slot)) keyed.set(row.slot, row);
    }
    slotRowsBySnapshot.set(slots, keyed);
  }
  return keyed;
}

function isStatusRecord(
  value: unknown,
): value is Readonly<FarmStatusSlotRow & Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A reserved successor may write its task before worker ownership transfers. */
export function ownsRunTaskWrite(row: Readonly<FarmStatusSlotRow> | null, runId: string): boolean {
  return Boolean(row && (row.current_run_id === runId || row.handoff_run_id === runId));
}

/** A deferred teardown retains its identity without retaining run occupancy. */
export function ownsRunSlotCleanup(
  row: Readonly<FarmStatusSlotRow> | null,
  runId: string,
): boolean {
  return Boolean(
    row && (row.current_run_id === runId || (!row.current_run_id && row.cleanup_run_id === runId)),
  );
}

/** A newer owner supersedes inactive cleanup bookkeeping, never an active teardown. */
export function hasSupersededSlotCleanup(row: Readonly<FarmStatusSlotRow> | null): boolean {
  return Boolean(
    row &&
    typeof row.current_run_id === 'string' &&
    row.current_run_id &&
    typeof row.cleanup_run_id === 'string' &&
    row.cleanup_run_id &&
    row.cleanup_run_id !== row.current_run_id &&
    !row.cleanup_release_token &&
    !row[SLOT_CLEANUP_STOP_UNCONFIRMED] &&
    !row[SLOT_RELEASING_SINCE] &&
    row.phase !== SLOT_PHASE_RELEASING,
  );
}

/**
 * Compute-and-apply slot transition in ONE serialized write: `decide` runs
 * INSIDE the write chain against the current row, so classification and the
 * matching write cannot be split by a rival write landing between them (the
 * flaw in running one CAS attempt per possible plan). Mark-type: never bumps
 * the epoch. Fires reset listeners when the applied transition declares it
 * ends ownership (a dying owner's reviewer sessions must still end).
 */
export async function transitionSlotStatus(
  slotId: string,
  decide: (
    slot: Readonly<FarmStatusSlotRow>,
  ) => { fields: FarmStatusSlotUpdate; endsOwnership?: boolean } | null,
): Promise<{ applied: boolean; epoch: number | null }> {
  let applied = false;
  let epoch: number | null = null;
  let endedOwnership = false;
  const next = writeChain.then(async () => {
    if (!existsSync(statusFile)) return;
    const content = await readFile(statusFile, 'utf-8');
    const data: FarmStatusFile = JSON.parse(content);
    const slots: FarmStatusSlotRow[] = data.slots ?? [];
    const slot = slots.find((s) => s.slot === slotId);
    if (!slot) return;
    const decision = decide(slot);
    if (!decision) return;
    Object.assign(slot, decision.fields);
    await atomicWriteStatus(data);
    triggerSlotUpdateHook();
    applied = true;
    epoch = Number(slot.slot_epoch) || 0;
    endedOwnership = decision.endsOwnership === true;
  });
  writeChain = next.catch(() => {});
  await next;
  if (applied && endedOwnership) {
    for (const listener of slotResetListeners) listener(slotId);
  }
  return { applied, epoch };
}

export async function resetSlot(slotId: string, warm = false): Promise<void> {
  // Lifecycle reset DOES NOT shut down resources. Release flips the slot
  // back to `ready` but leaves the simulator / dev-server / browser alive
  // so the next run can reuse warm infra and a human-driven manual build
  // in the worktree isn't yanked out from under them. Resource shutdown
  // is a separate explicit user action via slot.cleanup (the cleanup
  // button). The previous teardown-in-resetSlot path was the source of
  // the live-sim kill problem.
  void warm; // kept for API compatibility — caller still distinguishes warm vs cold elsewhere

  // A slot mid-release belongs to that teardown: publishing it back to ready
  // hands out a slot whose windows are still being killed and whose worktree is
  // still being reset. Every path that OWNS a release (`slotRelease`,
  // `cleanupSlotAfterRunFailure`) fences the slot and finishes through
  // `resetSlotIf` under its own epoch guard, so nothing legitimate resets
  // through the fence.
  //
  // Checked and written in ONE conditional update, not read-then-write.
  const applied = await resetSlotIf(
    slotId,
    (slot) =>
      slot.phase !== SLOT_PHASE_RELEASING &&
      !(slot.lifecycle === 'held' && slot.phase === 'occupied') &&
      !slot.manual_reservation,
    warm,
  );
  if (!applied) {
    console.log(
      `[state] slot ${slotId} has protected cleanup or occupancy; leaving its state intact`,
    );
  }
}

export async function markSlotBusy(
  slotId: string,
  phase: BusyPhase,
  agent: 'idle' | 'working' = 'idle',
): Promise<void> {
  await updateSlotStatus(slotId, { lifecycle: 'busy', phase, agent });
}

export async function markSlotHeld(slotId: string, phase: HeldPhase): Promise<void> {
  await updateSlotStatus(slotId, { lifecycle: 'held', phase, agent: 'idle' });
}

/**
 * Hold a slot only while `runId` still owns it. A slot its run already released (COMPLETE of an
 * artifact-only run) stays released: held by no run, every recovery would refuse it (2aecebfe).
 */
export async function markRunSlotHeld(
  slotId: string,
  runId: string,
  phase: HeldPhase,
): Promise<boolean> {
  return updateSlotStatusIf(slotId, (slot) => slot.current_run_id === runId, {
    lifecycle: 'held',
    phase,
    agent: 'idle',
  });
}

export { statusFile };
