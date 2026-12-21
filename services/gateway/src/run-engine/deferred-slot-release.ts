import type { Run, SlotReleaseParams } from '@farmslot/protocol';

/** A retiring engine loop cannot overwrite or consume its successor's teardown. */
export class DeferredSlotReleases {
  private readonly releases = new Map<string, { generation: number; params: SlotReleaseParams }>();

  constructor(private readonly isCurrent: (runId: string, generation: number) => boolean) {}

  defer(runId: string, generation: number, params: SlotReleaseParams): void {
    if (!this.isCurrent(runId, generation)) return;
    this.releases.set(runId, { generation, params });
  }

  take(runId: string, generation: number): SlotReleaseParams | undefined {
    const release = this.releases.get(runId);
    if (!release || release.generation !== generation) return undefined;
    this.releases.delete(runId);
    return release.params;
  }
}

/**
 * A terminal run's slot release that deferred its cleanup is a failed effect, never a quiet
 * success: the slot stays held, so the transition reports which slot and why. The held-slot pass
 * keeps retrying it. A release with nothing left to own (`released: false`, no reason) is settled.
 */
export function requireSlotReleased(
  run: Pick<Run, 'slotId'>,
  result: { released: boolean; skipped?: string },
): void {
  if (!result.released && result.skipped)
    throw new Error(`Slot ${run.slotId} was not released: ${result.skipped}`);
}
