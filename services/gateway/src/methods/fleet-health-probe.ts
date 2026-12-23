// fleet-health-probe.ts — a fleet refresh's project health check: its command and its verdict.
import {
  expandHook,
  getProjectField,
  type ProjectVars,
  type RawProjectJson,
  type SlotVars,
  withProjectMachineEnv,
} from '../core/index.js';
import { lazyImport } from '../core/lazy-import.js';
import { shellQuote } from '../core/tmux.js';
import { logHealthProbe } from '../fleet/probe-failure-log.js';

import type { SlotProbeOutcome } from './slot-probe-batch.js';

const PARSE_TIMEOUT_MS = 5_000;
const loadExec = lazyImport(() => import('../core/exec.js'));

/**
 * The health hook with the project and machine environment every other health check gets: a hook
 * that finds its tools through it fails without. Its stderr is kept, to say why it is not ready.
 */
export function healthProbeCommand(
  vars: SlotVars,
  projectJson: RawProjectJson,
  projectVars?: ProjectVars,
): string | undefined {
  const hook = expandHook('health_check', projectJson, vars, projectVars);
  if (!hook) return undefined;
  const command = `cd ${shellQuote(vars.remoteRepo)} && ${hook}`;
  try {
    return withProjectMachineEnv(command, vars, projectJson, projectVars);
  } catch (error) {
    // A bad project environment is this slot's failed health check, reported like the rest: thrown
    // here it would end the refresh of every machine.
    return `echo ${shellQuote(error instanceof Error ? error.message : String(error))} >&2; exit 1`;
  }
}

export async function readHealth(
  slotId: string,
  pj: RawProjectJson,
  result: SlotProbeOutcome,
): Promise<string> {
  const raw = result?.stdout.trim();
  logHealthProbe(slotId, result);
  if (!raw) return 'OFF';
  const parseCmd = getProjectField(pj, 'health.parse_health');
  if (!parseCmd) return 'OK';
  try {
    // Parse through project's parse command
    const { execLocal } = await loadExec();
    const parsed = await execLocal(`echo '${raw.replace(/'/g, "'\\''")}' | ${parseCmd}`, {
      timeout: PARSE_TIMEOUT_MS,
    });
    return parsed.stdout.trim() || 'Other';
  } catch {
    return 'OFF';
  }
}
