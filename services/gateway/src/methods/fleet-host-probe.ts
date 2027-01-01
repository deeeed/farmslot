import type { ExecResult } from '@farmslot/protocol';
import { currentProjectSources } from '@farmslot/slot-config';

import { currentSlotCommandExecutor } from '../core/exec-scope.js';
import { execOnSlot, type SlotVars } from '../core/index.js';
import { connectedMachineAt, noteHostProbeResult } from '../fleet/live-connectivity.js';
import { inspectNodeLinkPrograms } from '../fleet/node-link.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import {
  isNodeRequestNotAcceptedError,
  isNodeTransportUnavailableError,
} from '../fleet/node-transport-errors.js';

import type { HostCheck } from './fleet-slot-check.js';

export type HostProbeExec = (
  vars: SlotVars,
  cmd: string,
  opts: { timeout: number; cwd: string; nodeLinkLane?: 'control' | 'normal' },
) => Promise<ExecResult>;

export type NodeLinkProgramProbe = (
  machine: string,
  programs: string[],
  timeoutMs?: number,
) => Promise<{ paths: Record<string, string | null> }>;

function isDefinitiveNodeOfflineError(error: unknown): boolean {
  return (
    isNodeTransportUnavailableError(error) &&
    (error.reason === 'not-connected' || error.reason === 'disconnected') &&
    !isNodeRequestNotAcceptedError(error)
  );
}

/**
 * Probe reachability for a remote host. On `node-link` machines, prefer the fast ephemeral
 * control-lane `system.which` RPC (1 RTT, 0 fsyncs, no shell spawn, bounded by `timeoutMs`) over
 * durable shell `echo ok` so busy hosts do not falsely flip to `FAIL`; fall back to control-lane
 * `echo ok` if the node lacks `system.which` or hits a transient non-offline error while still
 * connected. Records live probe outcomes against the connection so wedged open sockets stay `FAIL`.
 */
export async function probeRemoteHostConnectivity(
  vars: SlotVars,
  timeoutMs: number,
  exec: HostProbeExec = execOnSlot,
  probeNodeLink?: NodeLinkProgramProbe,
): Promise<HostCheck> {
  const connectedAt = connectedMachineAt(vars.machine);
  const record = (outcome: 'ok' | 'fail'): HostCheck => {
    if (exec === execOnSlot || probeNodeLink !== undefined) {
      noteHostProbeResult(vars.machine, outcome, connectedAt);
    }
    return outcome;
  };

  const useNodeLinkFastPath =
    usesNodeLink(vars.machine) &&
    !currentSlotCommandExecutor() &&
    !currentProjectSources() &&
    (probeNodeLink !== undefined || exec === execOnSlot);

  if (useNodeLinkFastPath) {
    const inspect = probeNodeLink ?? inspectNodeLinkPrograms;
    if (probeNodeLink === undefined && !connectedAt) return record('fail');
    try {
      const { paths } = await inspect(vars.machine, ['sh'], timeoutMs);
      if (paths.sh) return record('ok');
    } catch (error) {
      if (isDefinitiveNodeOfflineError(error)) return record('fail');
      // Non-offline failure (e.g. older node without `system.which` or transient timeout):
      // fall through to control-lane `echo ok` before declaring the host unreachable.
    }
    try {
      const result = await exec(vars, 'echo ok', {
        timeout: timeoutMs,
        cwd: '/',
        nodeLinkLane: 'control',
      });
      return record(result.exitCode === 0 ? 'ok' : 'fail');
    } catch {
      return record('fail');
    }
  }

  try {
    // From `/`: this asks for the host, and the slot's own volume may not be mounted.
    const result = await exec(vars, 'echo ok', { timeout: timeoutMs, cwd: '/' });
    return record(result.exitCode === 0 ? 'ok' : 'fail');
  } catch {
    return record('fail');
  }
}
