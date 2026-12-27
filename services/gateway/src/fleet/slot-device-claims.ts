// Frees a slot's iOS simulator from agent-device. Its daemon is detached from the worker or the
// preflight that started it, so it outlives both and keeps the simulator claimed: the next run on
// the slot cannot open the device until the daemon is stopped.
import type {
  SimulatorClaimRequest,
  SimulatorClaimResult,
} from '@farmslot/agent-runtime/scripts/agent-device-claims.mjs';

import { loadProjectVars, readSlotField, type SlotVars } from '../core/index.js';
import { loadNodeProgram, runNodeProgram } from '../host-services/node-program.js';

const RELEASE_TIMEOUT_MS = 90_000;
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

/**
 * Stop the agent-device daemon left on the slot's own simulator and release its claim. The caller
 * owns the slot. Never throws: a claim that stays is reported and returned, not a reason to hold
 * the slot, since opening the device names the holder again.
 */
export async function releaseSlotDeviceClaims(vars: SlotVars, step?: Step): Promise<string | null> {
  const simulator = vars.resourceVars.udid || vars.resourceVars.simulator;
  if (vars.platform !== 'ios' || !simulator) return null;
  let left: string | null = null;
  let detail: string;
  try {
    const result = await runNodeProgram<SimulatorClaimResult>(
      vars,
      claimsProgram,
      await claimRequest(vars, simulator),
      { timeout: RELEASE_TIMEOUT_MS },
    );
    const stopped = result.stopped.length ? `stopped daemon ${result.stopped.join(', ')}; ` : '';
    if (result.outcome === 'held') left = result.detail ?? 'claim still held';
    detail = `${stopped}${simulator} ${result.outcome}${result.detail ? `: ${result.detail}` : ''}`;
  } catch (error) {
    // Best effort by contract: an unreachable node fails the caller's own teardown commands too.
    left = error instanceof Error ? error.message : String(error);
    detail = `${simulator} not checked: ${left}`;
  }
  console[left ? 'warn' : 'log'](`[agent-device] slot=${vars.slotId} ${detail}`);
  step?.('agent-device', detail);
  return left;
}

/** Before a preflight: a worker still at work on the slot keeps its device session. */
export async function releaseIdleSlotDeviceClaims(vars: SlotVars, step: Step): Promise<void> {
  if ((await readSlotField(vars.slotId, 'agent')) === 'working') return;
  await releaseSlotDeviceClaims(vars, step);
}
