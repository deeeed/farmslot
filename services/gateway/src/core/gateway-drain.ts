// gateway-drain.ts: the single owner of pre-restart drain state.
//
// A drain holds new disruptive pipeline steps (prepare, dispatch, review, complete and
// finalize/publish: complete resets the slot and can mutate the PR)
// gateway-wide or for one machine, and counts the ones still in flight, with the slot releases
// of runs that already ended and the eval debrief being asked for. Monitoring runs, queued runs
// and Chat sessions never enter the census. Every drain carries a TTL so a
// caller that crashed mid-deploy cannot leave admissions closed.
import { randomUUID } from 'node:crypto';

import {
  type DrainBlocker,
  type DrainState,
  type GatewayDrainParams,
  type GatewayDrainStatusResult,
  PipelineSteps as S,
} from '@farmslot/protocol';

import { loadSlotVars } from './config.js';
import { GatewayMethodError } from './method-error.js';

const DEFAULT_TTL_SEC = 900;
const MAX_TTL_SEC = 6 * 60 * 60;
const DISRUPTIVE_STEPS: ReadonlySet<string> = new Set([
  S.PREPARE,
  S.DISPATCH,
  S.REVIEW,
  S.COMPLETE,
  S.FINALIZE,
  // Publication-gate reviews and repairs; its operator card leaves the census while it waits.
  S.HUMAN_GATE,
]);

interface Hold {
  /** New on every begin, so a caller only ever waits on or cancels the hold it opened. */
  id: string;
  since: string;
  reason?: string;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  /** Node daemon pid when the machine drain began; a different pid means the node restarted. */
  nodePid?: number;
  /** Cancel asked while the daemon was unreachable; held until it acknowledges or expires. */
  cancelPending?: boolean;
}

let gatewayHold: Hold | undefined;
const machineHolds = new Map<string, Hold>();
const inflight = new Map<number, DrainBlocker>();
/**
 * A held step or a placement sleep. `machine` is the node drain it waits on ('*' for any node,
 * as placement may pick any); `runId` is the run whose own changes end the wait early.
 */
interface Waiter {
  runId: string;
  machine?: string;
  resume: () => void;
}
const waiters = new Set<Waiter>();
let nextToken = 0;

function wakeWhere(match: (waiter: Waiter) => boolean): void {
  for (const waiter of [...waiters])
    if (match(waiter)) {
      waiters.delete(waiter);
      waiter.resume();
    }
}

/** Resolves on the next wake that concerns this waiter; `cancel` drops it unresolved. */
function waitForWake(runId: string, machine?: string): { woken: Promise<void>; cancel(): void } {
  let waiter: Waiter | undefined;
  const woken = new Promise<void>((resume) => {
    waiter = { runId, machine, resume };
    waiters.add(waiter);
  });
  return { woken, cancel: () => waiters.delete(waiter!) };
}

/** A cancel, pause or generation bump of this run: its held step or placement wait rechecks now. */
export function wakeRunWaiters(runId: string): void {
  wakeWhere((waiter) => waiter.runId === runId);
}

/**
 * Sleep `ms` through `sleep`, cut short when a gateway or node drain ends (cancel or expiry) or
 * when this run changes: a placement wait for a draining node resumes as soon as it takes runs.
 */
export async function sleepUntilDrainEnds(
  runId: string,
  ms: number,
  sleep: (ms: number, value: undefined, options: { signal: AbortSignal }) => Promise<unknown>,
): Promise<void> {
  const settled = new AbortController();
  const wake = waitForWake(runId, '*');
  try {
    await Promise.race([sleep(ms, undefined, { signal: settled.signal }), wake.woken]);
  } finally {
    settled.abort();
    wake.cancel();
  }
}

function ttlMs(ttlSec: number | undefined): number {
  const sec = ttlSec ?? DEFAULT_TTL_SEC;
  if (!Number.isFinite(sec) || sec <= 0 || sec > MAX_TTL_SEC)
    throw new GatewayMethodError('INVALID_PARAMS', `ttlSec must be in (0, ${MAX_TTL_SEC}]`);
  return sec * 1000;
}

function openHold(
  previous: Hold | undefined,
  params: GatewayDrainParams,
  expire: (id: string) => void,
): Hold {
  const ms = ttlMs(params.ttlSec);
  if (params.holdId !== undefined && (typeof params.holdId !== 'string' || !params.holdId.trim()))
    throw new GatewayMethodError('INVALID_PARAMS', 'holdId must be a non-empty string');
  if (previous) clearTimeout(previous.timer);
  const id = params.holdId ?? randomUUID();
  const timer = setTimeout(() => expire(id), ms);
  timer.unref?.();
  return {
    id,
    since: previous?.since ?? new Date().toISOString(),
    reason: params.reason ?? previous?.reason,
    expiresAt: Date.now() + ms,
    timer,
    nodePid: previous?.nodePid,
  };
}

function stateOf(hold: Hold | undefined): DrainState {
  if (!hold) return { draining: false };
  return {
    draining: true,
    holdId: hold.id,
    drainingSince: hold.since,
    ...(hold.reason ? { reason: hold.reason } : {}),
    expiresAt: new Date(hold.expiresAt).toISOString(),
    ...(hold.cancelPending ? { cancelPending: true } : {}),
  };
}

export function isDisruptiveStep(step: string): boolean {
  return DISRUPTIVE_STEPS.has(step);
}

export function beginGatewayDrain(params: GatewayDrainParams = {}): GatewayDrainStatusResult {
  gatewayHold = openHold(gatewayHold, params, (id) => {
    console.warn('[drain] gateway drain expired; admissions reopened');
    cancelGatewayDrain(id);
  });
  return gatewayDrainStatus();
}

/** With `holdId`, only that hold is cancelled; a hold another caller opened since stays. */
export function cancelGatewayDrain(holdId?: string): GatewayDrainStatusResult {
  if (holdId !== undefined && gatewayHold?.id !== holdId) return gatewayDrainStatus();
  if (gatewayHold) clearTimeout(gatewayHold.timer);
  gatewayHold = undefined;
  wakeWhere(() => true);
  return gatewayDrainStatus();
}

/** One row per run, step and machine: a release inside its run's own teardown is one wait. */
function drainBlockers(): DrainBlocker[] {
  const rows = new Map<string, DrainBlocker>();
  for (const blocker of inflight.values()) {
    const key = JSON.stringify([blocker.runId, blocker.step, blocker.machine]);
    if (!rows.has(key)) rows.set(key, blocker);
  }
  return [...rows.values()];
}

export function gatewayDrainStatus(): GatewayDrainStatusResult {
  const blocking = drainBlockers();
  return { ...stateOf(gatewayHold), drained: blocking.length === 0, blocking };
}

export function isGatewayDraining(): boolean {
  return gatewayHold !== undefined;
}

export function beginMachineDrain(
  machine: string,
  params: GatewayDrainParams,
  nodePid: number | undefined,
): DrainState {
  const hold = openHold(machineHolds.get(machine), params, (id) => {
    console.warn(`[drain] node ${machine} drain expired; admissions reopened`);
    cancelMachineDrain(machine, id);
  });
  hold.nodePid ??= nodePid;
  machineHolds.set(machine, hold);
  return stateOf(hold);
}

/** With `holdId`, only that hold is cancelled; a hold another caller opened since stays. */
export function cancelMachineDrain(machine: string, holdId?: string): boolean {
  const hold = machineHolds.get(machine);
  if (!hold || (holdId !== undefined && hold.id !== holdId)) return false;
  clearTimeout(hold.timer);
  machineHolds.delete(machine);
  wakeWhere((waiter) => waiter.machine === machine || waiter.machine === '*');
  return true;
}

/**
 * The daemon could not acknowledge a cancel, so it may keep refusing executions until its own
 * TTL: keep the hold (and with it the placement exclusion) until it acknowledges. False when
 * there is no hold to keep.
 */
export function markMachineDrainCancelPending(machine: string, holdId?: string): boolean {
  const hold = machineHolds.get(machine);
  if (!hold || (holdId !== undefined && hold.id !== holdId)) return false;
  hold.cancelPending = true;
  return true;
}

export function isMachineDrainCancelPending(machine: string): boolean {
  return machineHolds.get(machine)?.cancelPending === true;
}

export function machineDrainState(machine: string): DrainState {
  return stateOf(machineHolds.get(machine));
}

export function isMachineDraining(machine: string): boolean {
  return machineHolds.has(machine);
}

/** A replacement daemon process starts undrained, so the gateway-side hold ends with it. */
export function clearMachineDrainForNodeProcess(machine: string, pid: number): void {
  const hold = machineHolds.get(machine);
  // An unknown pid means the daemon was offline when the drain began; any registration is new.
  if (!hold || hold.nodePid === pid) return;
  console.log(`[drain] node ${machine} restarted (pid ${hold.nodePid} -> ${pid}); drain cleared`);
  cancelMachineDrain(machine);
}

export function machineDrainBlockers(machine: string): DrainBlocker[] {
  return drainBlockers().filter(
    (blocker) =>
      blocker.machine === machine ||
      // Its node is still being looked up, or is unknown: it may be this one.
      (blocker.step === SLOT_RELEASE_WORK && !blocker.machine),
  );
}

function admissionHoldReason(machine: string | undefined): string | null {
  if (gatewayHold) return 'gateway draining';
  if (machine && machineHolds.has(machine)) return `node ${machine} draining`;
  return null;
}

export interface DisruptiveAdmission {
  runId: string;
  step: string;
  machine?: string;
  /** Called once when the step is held; lets the caller surface the hold. */
  onHeld?: (reason: string) => void;
  /** Rechecked after every drain change; false abandons the admission. */
  stillWanted: () => boolean;
}

/**
 * Wait until no drain covers this step, then count it in flight. Returns the release
 * callback, or null when the caller stopped wanting the step while it was held.
 */
export async function admitDisruptiveStep(
  admission: DisruptiveAdmission,
): Promise<(() => void) | null> {
  let notified = false;
  for (;;) {
    const reason = admissionHoldReason(admission.machine);
    if (!reason) break;
    if (!notified) {
      notified = true;
      admission.onHeld?.(reason);
    }
    await waitForWake(admission.runId, admission.machine).woken;
    if (!admission.stillWanted()) return null;
  }
  return countInFlight({
    runId: admission.runId,
    step: admission.step,
    ...(admission.machine ? { machine: admission.machine } : {}),
    startedAt: new Date().toISOString(),
  });
}

function countInFlight(blocker: DrainBlocker): () => void {
  const token = ++nextToken;
  inflight.set(token, blocker);
  return () => {
    inflight.delete(token);
  };
}

export const SLOT_RELEASE_WORK = 'slot-release';

/**
 * Count an ended run's slot teardown until it settles, so a restart waits for it. It is never
 * held: the run is over, and a slot left half released is what a drain is there to prevent.
 */
export async function whileSlotReleases<T>(
  runId: string,
  slotId: string,
  release: () => Promise<T>,
): Promise<T> {
  const blocker: DrainBlocker = {
    runId,
    step: SLOT_RELEASE_WORK,
    startedAt: new Date().toISOString(),
  };
  const settled = countInFlight(blocker);
  // Counted for its node too: a draining daemon refuses the commands a release still needs. Read
  // beside the release, which must start at once.
  void loadSlotVars(slotId).then(
    ({ machine }) => {
      blocker.machine = machine;
    },
    (error: unknown) =>
      // The release reports its own slot failure; a gateway drain still counts it.
      console.warn(`[drain] release of ${slotId} has no known node: ${(error as Error).message}`),
  );
  try {
    return await release();
  } finally {
    settled();
  }
}
