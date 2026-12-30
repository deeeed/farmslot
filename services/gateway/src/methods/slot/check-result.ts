import type { SlotCheckResult, SlotHealth, SlotStatus } from '@farmslot/protocol';

import type { SlotVars } from '../../core/index.js';
import { nodeLinkTurnedOff } from '../../fleet/node-link-policy.js';
import {
  isNodeRequestNotAcceptedError,
  isNodeTransportUnavailableError,
} from '../../fleet/node-transport-errors.js';

import type { CheckStep } from './shared.js';

/**
 * The cached health field each live probe re-observes. The field for the node connection is still
 * named `ssh`: Companion 0.20.0, Command Center and the CLI read `health.ssh`.
 */
const LIVE_HEALTH_FIELD: Readonly<Record<string, keyof SlotHealth>> = {
  'node-link': 'ssh',
  device: 'device',
  devserver: 'devserver',
  health: 'cdp',
};

/** How a node that ran the probe was reached, for slot check and prepare. */
export function nodeConnectedDetail(machine: string): string {
  return nodeLinkTurnedOff(machine)
    ? `Connected to ${machine}, but its pool file turns node-link off`
    : `Connected via node-link to ${machine}`;
}

/** Only a missing or lost connection is offline: a slow or draining node still has one. */
export function nodeProbeFailureDetail(machine: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const offline =
    isNodeTransportUnavailableError(error) &&
    (error.reason === 'not-connected' || error.reason === 'disconnected') &&
    !isNodeRequestNotAcceptedError(error);
  return offline ? `Node offline: ${message}` : `Node check failed on ${machine}: ${message}`;
}

/**
 * The `slot.check` result for the probes it just ran. The fleet snapshot can be minutes old, so a
 * live failure overrides its cached health, and a slot that is not ready is never dispatchable.
 */
export function slotCheckResult(
  slotVars: SlotVars,
  checks: readonly CheckStep[],
  cached: SlotStatus | undefined,
): { ready: boolean; failures: number; warnings: number; result: SlotCheckResult } {
  const failures = checks.filter((c) => c.status === 'fail').length;
  const warnings = checks.filter((c) => c.status === 'warn').length;
  const ready = failures === 0 && warnings === 0;
  const slot = cached ?? unknownSlot(slotVars);
  const health = { ...slot.health };
  for (const check of checks) {
    const field = LIVE_HEALTH_FIELD[check.name];
    if (field && check.status === 'fail') health[field] = 'FAIL';
  }
  return {
    ready,
    failures,
    warnings,
    result: {
      slot: { ...slot, health, dispatchable: slot.dispatchable && ready },
      checks: checks.map((c) => {
        const status = c.status === 'warn' ? 'fail' : c.status === 'skip' ? 'pass' : c.status;
        return { name: c.name, status, detail: c.detail };
      }),
    },
  };
}

function unknownSlot(slotVars: SlotVars): SlotStatus {
  return {
    slot: slotVars.slotId,
    machine: slotVars.machine,
    platform: slotVars.platform,
    project: slotVars.projectName,
    health: { ssh: '-', device: '-', devserver: '-', cdp: '-', fixtures: '-' },
    branch: '-',
    agent: 'idle',
    enabled: slotVars.slotEnabled,
    dispatchable: false,
    lifecycle: slotVars.slotMode === 'disabled' ? 'disabled' : 'ready',
    phase: null,
    warm: false,
    taskId: null,
    taskFile: null,
    dispatchedAt: null,
    completedAt: null,
    runner: null,
    model: null,
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
  };
}
