// screen-arbiter.ts — ADR-081 §3.1 single-source arbiter (pure).
// One capture source runs per target. Each target keeps a consumer table; the source
// runs at the highest admitted tier, subject to the per-host focus cap and to recording
// pins (a recording forbids any encoder change while it is attached).

import {
  maxScreenStreamTier,
  SCREEN_STREAM_FOCUS_CAP_PER_HOST,
  type ScreenStreamTier,
} from '@farmslot/protocol';

export type ScreenConsumerKind = 'stream' | 'record' | 'probe';

export interface ScreenConsumer {
  id: string;
  kind: ScreenConsumerKind;
  requestedTier: ScreenStreamTier;
}

export interface TierArbitrationInput {
  consumers: Iterable<ScreenConsumer>;
  /** Tier the source runs at now; null before the source exists. */
  currentTier: ScreenStreamTier | null;
  /** Other targets on this node currently running (or starting) at `focus`. */
  otherFocusTargets: number;
  hostFocusCap?: number;
  /** Highest tier the source can produce (`grid` for a v1 capture-helper). */
  maxSupportedTier?: ScreenStreamTier;
}

export function arbitrateTier(input: TierArbitrationInput): ScreenStreamTier {
  if (input.maxSupportedTier === 'grid') return 'grid';
  const consumers = Array.from(input.consumers);
  if (input.currentTier && consumers.some((consumer) => consumer.kind === 'record')) {
    return input.currentTier;
  }
  const desired = maxScreenStreamTier(consumers.map((consumer) => consumer.requestedTier));
  if (desired === 'focus' && input.currentTier !== 'focus') {
    const cap = input.hostFocusCap ?? SCREEN_STREAM_FOCUS_CAP_PER_HOST;
    if (input.otherFocusTargets >= cap) return 'grid';
  }
  return desired;
}

/** Which targets on this node run (or are starting) at `focus`; feeds the host cap. */
export class HostFocusLedger {
  private readonly focus = new Set<string>();

  set(targetKey: string, tier: ScreenStreamTier | null): void {
    if (tier === 'focus') this.focus.add(targetKey);
    else this.focus.delete(targetKey);
  }

  othersAt(targetKey: string): number {
    return this.focus.size - (this.focus.has(targetKey) ? 1 : 0);
  }

  clear(): void {
    this.focus.clear();
  }
}

export const hostFocusLedger = new HostFocusLedger();

/** Old gateways send no tier: anything above the grid frame rate asks for focus. */
export function tierForLegacyRequest(maxFps: number | undefined): ScreenStreamTier {
  return maxFps !== undefined && maxFps > 15 ? 'focus' : 'grid';
}
