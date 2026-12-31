// Frees a slot's iOS simulator from agent-device. Its daemon is detached from the worker or the
// preflight that started it, so it outlives both and keeps the simulator claimed: the next run on
// the slot cannot open the device until the daemon is stopped.
import type {
  SimulatorClaimRequest,
  SimulatorClaimResult,
} from '@farmslot/agent-runtime/scripts/agent-device-claims.mjs';

import { loadProjectVars, loadSlotVars, readSlotRow, type SlotVars } from '../core/index.js';
import type { FarmStatusSlotRow } from '../core/slot-status-row.js';
import { loadNodeProgram, runNodeProgram } from '../host-services/node-program.js';

import { isManualReservationActive } from './manual-reservation.js';

const RELEASE_TIMEOUT_MS = 60_000;
/** Well inside the CLI's inactivity limit, which a silent release would run into. */
const HEARTBEAT_MS = 10_000;
const claimsProgram = loadNodeProgram(
  new URL(import.meta.resolve('@farmslot/agent-runtime/scripts/agent-device-claims.mjs')),
);

type Step = (phase: string, detail: string) => void;

/** The recipe provider ships the agent-device its runs use; a pool value names its root. */
async function claimRequest(vars: SlotVars, simulator: string): Promise<SimulatorClaimRequest> {
  const { projectJson } = await loadProjectVars(vars.projectName);
  const env = projectJson.recipe?.provider?.root?.env;
  if (!env) return { simulator };
  const providerRoot = vars.machineEnv?.[env];
  return { simulator, providerRootEnv: env, ...(providerRoot ? { providerRoot } : {}) };
}

export interface SlotDeviceClaimOptions {
  step?: Step;
  /** Checked once the device is fenced: the caller still owns the slot. */
  owns?: (row: Readonly<FarmStatusSlotRow>) => boolean | Promise<boolean>;
  /** Also report claims that the installed agent-device could not list, as one that may be left. */
  strict?: boolean;
}

/** Null when nothing was left to report; `left` says why a claim may still be there. */
async function freeSimulator(vars: SlotVars, simulator: string, strict?: boolean) {
  const { outcome, stopped, detail, uninspected } = await runNodeProgram<SimulatorClaimResult>(
    vars,
    claimsProgram,
    await claimRequest(vars, simulator),
    { timeout: RELEASE_TIMEOUT_MS },
  );
  const summary = `${stopped.length ? `stopped daemon ${stopped.join(', ')}; ` : ''}${simulator} ${outcome}`;
  return {
    detail: detail ? `${summary}: ${detail}` : summary,
    left:
      outcome === 'held' || (strict && uninspected) ? (detail ?? 'claim may still be held') : null,
  };
}

/**
 * Stop the agent-device daemon left on the slot's own simulator and release its claim, for the
 * run whose use of the slot ends (`null` when none is known: every lease on the slot then refuses).
 * It runs as a device control, so a slot that borrows the simulator refuses it, and no slot can
 * acquire the simulator meanwhile. Never throws: a claim that stays is reported and returned, not
 * a reason to hold the slot, since opening the device names the holder again.
 */
export async function releaseSlotDeviceClaims(
  slotId: string,
  ownerRunId: string | null,
  { step, owns, strict }: SlotDeviceClaimOptions = {},
): Promise<string | null> {
  let left: string | null;
  let detail: string;
  const startedAt = Date.now();
  // From the start: another device control of the slot can hold the registry's queue for minutes.
  const heartbeat = setInterval(() => {
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    step?.('agent-device', `Waiting to free the simulator of agent-device… ${seconds}s`);
  }, HEARTBEAT_MS);
  try {
    const vars = await loadSlotVars(slotId);
    const simulator = vars.resourceVars.udid || vars.resourceVars.simulator;
    if (vars.platform !== 'ios' || !simulator) return null;
    const { getRuntimeCapabilityRegistry } = await import('../methods/runtime-capabilities.js');
    const guarded = await getRuntimeCapabilityRegistry().withSlotResourceShutdown(
      slotId,
      ownerRunId ?? '',
      'agent-device',
      true,
      async () => {
        const row = owns ? await readSlotRow(slotId) : null;
        if (owns && !(row && (await owns(row)))) {
          const inUse = `${simulator} left alone: the slot is in use`;
          return { detail: inUse, left: inUse };
        }
        return freeSimulator(vars, simulator, strict);
      },
    );
    ({ detail, left } = guarded.ok
      ? guarded.value
      : { detail: `${simulator} left alone: ${guarded.reason}`, left: guarded.reason });
  } catch (error) {
    // Best effort by contract: an unreachable node fails the caller's own teardown commands too.
    left = error instanceof Error ? error.message : String(error);
    detail = `simulator not checked: ${left}`;
  } finally {
    clearInterval(heartbeat);
  }
  console[left ? 'warn' : 'log'](`[agent-device] slot=${slotId} ${detail}`);
  step?.('agent-device', detail);
  return left;
}

/**
 * Before a preflight. An idle agent is not an idle slot: a paused or gated run, a pending handoff
 * and a manual reservation keep their device session. Only the run this prepare is for, or no
 * run, may hold the row, and a lease of any run refuses.
 */
export async function releaseIdleSlotDeviceClaims(
  slotId: string,
  preparingRunId: string | undefined,
  step: Step,
): Promise<void> {
  const free = (runId: unknown) => !runId || runId === preparingRunId;
  await releaseSlotDeviceClaims(slotId, null, {
    step,
    owns: (row) =>
      row.agent !== 'working' &&
      free(row.current_run_id) &&
      free(row.handoff_run_id) &&
      !isManualReservationActive(row),
  });
}
