import type { SlotVars } from '../../core/index.js';

/** Heavy phases one host runs at once; set in the pool's `env` for one host, or on the gateway. */
export const MAX_CONCURRENT_HEAVY_PREPARE = 'FARMSLOT_MAX_CONCURRENT_HEAVY_PREPARE';
const DEFAULT_MAX_CONCURRENT_HEAVY_PREPARE = 1;
/** Slots that build, bundle, or launch a browser or a device. */
const HEAVY_PLATFORMS: ReadonlySet<string> = new Set(['chrome-extension', 'web', 'ios', 'android']);
/** Progress while queued, so a client's idle timeout does not end the wait first. */
const WAIT_PROGRESS_MS = 30_000;

interface Waiter {
  limit: number;
  grant: () => void;
}
/** One grant. A slot may hold one per phase, so a grant is not the slot id. */
interface Holder {
  slotId: string;
  phase: string;
}
interface HostPermits {
  holders: Set<Holder>;
  waiting: Waiter[];
}
const hosts = new Map<string, HostPermits>();

export function maxConcurrentHeavyPrepare(vars: Pick<SlotVars, 'machineEnv'>): number {
  const raw =
    vars.machineEnv?.[MAX_CONCURRENT_HEAVY_PREPARE] ?? process.env[MAX_CONCURRENT_HEAVY_PREPARE];
  if (raw === undefined) return DEFAULT_MAX_CONCURRENT_HEAVY_PREPARE;
  const value = Number(raw);
  if (!raw.trim() || !Number.isSafeInteger(value) || value < 1)
    throw new Error(`${MAX_CONCURRENT_HEAVY_PREPARE} must be a positive integer, got '${raw}'`);
  return value;
}

/** Hands free permits to the queue in arrival order, and forgets a host nobody uses. */
function grantNext(machine: string, host: HostPermits): void {
  while (host.waiting[0] && host.holders.size < host.waiting[0].limit)
    host.waiting.shift()?.grant();
  if (!host.holders.size && !host.waiting.length) hosts.delete(machine);
}

export interface HeavyPermitRequest {
  vars: Pick<SlotVars, 'slotId' | 'machine' | 'platform' | 'machineEnv'>;
  /** What the slot is about to do, for the progress lines. */
  phase: string;
  signal: AbortSignal;
  onStep: (detail: string) => void;
  progressMs?: number;
}

/**
 * Takes one of the host's heavy-phase permits, queueing until one is free. Several dependency
 * installs, builds or browser and device launches at once overload a host: each gets slower, and
 * launches time out. Slots of other platforms take none.
 * Returns an idempotent release.
 */
export async function acquireHostHeavyPermit(input: HeavyPermitRequest): Promise<() => void> {
  const { vars, phase, signal, onStep } = input;
  if (!HEAVY_PLATFORMS.has(vars.platform)) return () => {};
  if (signal.aborted) throw new Error('Prepare cancelled');
  const { machine, slotId } = vars;
  const limit = maxConcurrentHeavyPrepare(vars);
  const host = hosts.get(machine) ?? { holders: new Set(), waiting: [] };
  hosts.set(machine, host);
  const holder: Holder = { slotId, phase };
  const release = () => {
    if (host.holders.delete(holder)) grantNext(machine, host);
  };
  if (!host.waiting.length && host.holders.size < limit) {
    host.holders.add(holder);
    return release;
  }

  const startedAt = Date.now();
  const waited = () => `${Math.round((Date.now() - startedAt) / 1000)}s`;
  const running = () =>
    [...host.holders].map((held) => `${held.slotId} running ${held.phase}`).join(', ');
  // The last line is the one a finished step keeps, so it repeats what held the host.
  const blockedBy = running();
  await new Promise<void>((resolve, reject) => {
    const settle = () => {
      clearInterval(progress);
      signal.removeEventListener('abort', cancel);
    };
    const leave = (error: unknown) => {
      settle();
      host.waiting.splice(host.waiting.indexOf(waiter), 1);
      grantNext(machine, host);
      reject(error);
    };
    const waiter: Waiter = {
      limit,
      grant: () => {
        settle();
        host.holders.add(holder);
        resolve();
      },
    };
    const cancel = () => leave(new Error('Prepare cancelled'));
    // A run removed meanwhile makes the step update throw; its place in the queue goes with it.
    const report = () => {
      try {
        onStep(
          `Waiting to run ${phase} on ${machine} (${waited()}): ${running()}, limit ${limit}, queue position ${host.waiting.indexOf(waiter) + 1} of ${host.waiting.length}`,
        );
      } catch (error) {
        leave(error);
      }
    };
    const progress = setInterval(report, input.progressMs ?? WAIT_PROGRESS_MS);
    host.waiting.push(waiter);
    signal.addEventListener('abort', cancel, { once: true });
    report();
  });
  try {
    onStep(`Acquired ${machine} for ${phase} after ${waited()}; queued behind ${blockedBy}`);
  } catch (error) {
    release();
    throw error;
  }
  return release;
}

/** The permit one prepare takes for each heavy phase and gives back between them. */
export interface HeavyPhases {
  enter(phase: string): Promise<void>;
  leave(): void;
}

/** An exempt prepare takes no permit: a blind review installs JS dependencies and starts nothing. */
export function heavyPhases(
  vars: HeavyPermitRequest['vars'],
  signal: AbortSignal,
  stream: { step(name: string, detail: string): void },
  exempt: boolean,
): HeavyPhases {
  let release: (() => void) | undefined;
  const onStep = (detail: string) => stream.step('host-permit', detail);
  return {
    enter: async (phase) => {
      if (!exempt) release ??= await acquireHostHeavyPermit({ vars, phase, signal, onStep });
    },
    leave: () => {
      release?.();
      release = undefined;
    },
  };
}
