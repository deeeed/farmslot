// ADR-081 §3.1 screen-stream quality tiers and the requested-vs-effective negotiation
// contract shared by the browser, the gateway and the node capture owner.

/** A viewer requests a tier; one capture source per target runs at the highest
 *  admitted requirement and every viewer of that target shares that stream. */
export type ScreenStreamTier = 'grid' | 'focus';

export interface ScreenStreamTierProfile {
  maxFps: number;
  /** Long-edge cap in pixels (even-aligned by the encoder). */
  maxSize: number;
  bitrateBps: number;
}

export const SCREEN_STREAM_TIER_PROFILES: Readonly<
  Record<ScreenStreamTier, ScreenStreamTierProfile>
> = {
  grid: { maxFps: 15, maxSize: 720, bitrateBps: 800_000 },
  focus: { maxFps: 60, maxSize: 1080, bitrateBps: 3_000_000 },
};

/** Default admission caps for `focus` (ADR-081 locked decision 2). */
export const SCREEN_STREAM_FOCUS_CAP_PER_VIEWER = 1;
export const SCREEN_STREAM_FOCUS_CAP_PER_HOST = 2;

export function isScreenStreamTier(value: unknown): value is ScreenStreamTier {
  return value === 'grid' || value === 'focus';
}

/** Highest tier wins: one admitted `focus` consumer lifts the source to `focus`. */
export function maxScreenStreamTier(tiers: Iterable<ScreenStreamTier>): ScreenStreamTier {
  for (const tier of tiers) if (tier === 'focus') return 'focus';
  return 'grid';
}

/** Gateway -> node `screen.subscribe` v2 additions (the v1 fields stay on
 *  `ScreenSubscribeParams`). `consumerId` is unique per gateway subscriber so the
 *  node's per-target consumer table survives tier changes and resubscribes. */
export interface ScreenSubscribeV2Fields {
  protocolVersion?: number;
  consumerId?: string;
  tier?: ScreenStreamTier;
}

export interface ScreenSubscribeResult {
  ok: true;
  /** 2 when the node emits 0xAE frames for this subscription, else 1 (0xAF). */
  protocolVersion: number;
  requestedTier: ScreenStreamTier;
  effectiveTier: ScreenStreamTier;
  captureGen: number;
  geomGen: number;
  width: number;
  height: number;
  geometryTrusted: boolean;
}

export interface ScreenRequestIdrParams {
  slotId: string;
  platform: string;
  resourceId?: string;
  frameKey?: string;
  captureGen?: number;
}

export interface StreamRequestIdrParams {
  slotId: string;
  platform?: string;
  resourceId?: string;
}

/** `requested` is false when the per-viewer 1/s budget swallowed the request. */
export interface StreamRequestIdrResult {
  ok: true;
  requested: boolean;
}

export interface StreamTierChangedPayload {
  slotId: string;
  resourceId?: string;
  platform?: string;
  requestedTier: ScreenStreamTier;
  effectiveTier: ScreenStreamTier;
}
