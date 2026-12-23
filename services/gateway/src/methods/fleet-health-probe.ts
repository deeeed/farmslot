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
import { loggableText, logHealthProbe } from '../fleet/probe-failure-log.js';

import type { SlotProbeOutcome } from './slot-probe-batch.js';

const PARSE_TIMEOUT_MS = 5_000;
const loadExec = lazyImport(() => import('../core/exec.js'));

export interface HealthProbe {
  /** Absent when the project has no health hook, or `refusal` says why it cannot run. */
  command?: string;
  /** Row fields of a slot whose project environment cannot be built: no command would run on it. */
  refusal?: { configError: string; dispatchable: false };
}

/**
 * The health hook with the project and machine environment every other health check gets: a hook
 * that finds its tools through it fails without. Its stderr is kept, to say why it is not ready.
 */
export function healthProbe(
  vars: SlotVars,
  projectJson: RawProjectJson,
  projectVars?: ProjectVars,
): HealthProbe {
  const hook = expandHook('health_check', projectJson, vars, projectVars);
  if (!hook) return {};
  const command = `cd ${shellQuote(vars.remoteRepo)} && ${hook}`;
  try {
    return { command: withProjectMachineEnv(command, vars, projectJson, projectVars) };
  } catch (error) {
    // Thrown here, one project's bad environment would end the refresh of every machine.
    // Its message quotes the bad entry, which may hold a pasted credential.
    const configError = loggableText(error instanceof Error ? error.message : String(error));
    console.error(`[fleet.refresh] ${vars.slotId}: health check not run: ${configError}`);
    return { refusal: { configError, dispatchable: false } };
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
