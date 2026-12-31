// What a release stops besides the agent. An ordinary release keeps simulators and dev servers warm
// for the next run; a forced manual reset (`stopResources`) stops them all.
import type { ResourceDefinition } from '@farmslot/protocol';

import { releaseSlotDeviceClaims } from '../../fleet/slot-device-claims.js';
import {
  settleShutdown,
  SHUTDOWN_HOOK_SETTLE_GRACE_MS,
} from '../../run-lifecycle/unconfirmed-stops.js';

export interface StopReleasedSlotResourcesOptions {
  /** Stop every resource, and report what survives. Otherwise only the device claim is freed. */
  all?: boolean;
  step: (name: string, detail: string) => void;
  /** Throws once the release has lost its claim on the slot. */
  assertClaim: () => Promise<void>;
  settleGraceMs?: number;
}

/**
 * A phone on USB stays on between runs. Its project declares that with a shutdown hook that does
 * nothing, and its health hook keeps reporting it connected, so it is no process left behind.
 */
function staysOn({ type, hooks }: ResourceDefinition): boolean {
  return type === 'device' && /^(?:true|:)$/u.test(hooks?.shutdown?.trim() ?? '');
}

/**
 * Free the slot's simulator from agent-device and, with `all`, stop every resource of the slot in
 * reverse boot order. Runs under the release's own fence, and each stop is refused while another
 * slot uses the device. Returns what may still run, for the release to keep the slot held. It
 * removes no files.
 */
export async function stopReleasedSlotResources(
  slotId: string,
  ownerRunId: string | null,
  {
    all,
    step,
    assertClaim,
    settleGraceMs = SHUTDOWN_HOOK_SETTLE_GRACE_MS,
  }: StopReleasedSlotResourcesOptions,
): Promise<string | null> {
  // While the simulator still runs, so the daemon can close its session and test runner.
  const claim = await releaseSlotDeviceClaims(slotId, ownerRunId, {
    step,
    strict: all,
    owns: async () => {
      await assertClaim();
      return true;
    },
  });
  // Reported as a step; a claim that stays does not hold an ordinarily released slot.
  if (!all) return null;
  const failures = claim ? [`agent-device: ${claim}`] : [];
  const { deleteActiveResource, resolveSlotResources } =
    await import('../../fleet/resource-manager.js');
  const { shutdownSlotResource } = await import('../../fleet/slot-cleanup.js');
  const { getRuntimeCapabilityRegistry } = await import('../runtime-capabilities.js');
  for (const { id, definition } of (await resolveSlotResources(slotId)).reverse()) {
    if (!definition.controllable || !definition.hooks?.shutdown || staysOn(definition)) continue;
    await assertClaim();
    step('resources', `Stopping ${id}...`);
    const guarded = await getRuntimeCapabilityRegistry().withSlotResourceShutdown(
      slotId,
      ownerRunId ?? '',
      id,
      definition.type === 'device',
      async (retainDevice) => {
        await assertClaim();
        const pending: Parameters<typeof shutdownSlotResource>[4] = [];
        const result = await shutdownSlotResource(
          slotId,
          id,
          true,
          !!definition.hooks?.health,
          pending,
        );
        // Past the grace the slot queue moves on, but the device stays fenced until the hook ends.
        const { outcome, late } = await settleShutdown(result, pending, settleGraceMs);
        if (late) retainDevice(late);
        return outcome;
      },
    );
    const left = !guarded.ok
      ? guarded.reason
      : guarded.value.torn
        ? null
        : (guarded.value.reason ?? 'shutdown not confirmed');
    if (left) failures.push(`${id}: ${left}`);
    else deleteActiveResource(slotId, id);
    step('resources', left ? `${id} not stopped: ${left}` : `${id} stopped`);
  }
  return failures.length ? `Slot resources did not stop (${failures.join('; ')})` : null;
}
