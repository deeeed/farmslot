// stream.ts — Screen stream and thumbnail subscription routes

import {
  Events,
  Methods,
  type StreamRequestIdrParams,
  type StreamRequestIdrResult,
  type StreamSubscribeParams,
  type StreamSubscribeResult,
  type StreamTierChangedPayload,
  type StreamUnsubscribeParams,
} from '@farmslot/protocol';

import {
  streamFeedKey,
  streamRetier,
  streamSubscribe,
  streamUnsubscribe,
} from '../../methods/stream-feed.js';
import { getAllThumbnails, subscribeThumbnails } from '../../observability/thumbnail-cache.js';
import {
  admitScreenSubscription,
  requestViewerKeyframe,
  type ScreenFrameHandler,
  type ScreenSocket,
} from '../../runtime/screen-session.js';

import type { DomainRouteTable } from './types.js';

/** The per-connection stream state these routes manage (a `ClientState` slice). */
export interface StreamFeedState {
  ws: ScreenSocket;
  screenHandlers: Map<string, ScreenFrameHandler>;
}

/** Called once the `stream.subscribe` response was sent: frames for it may flow from now on, so
 *  the browser always holds its resourceIndex before the first binary frame (ADR-081 §3.4). */
export function activateStreamSubscription(state: StreamFeedState, params: unknown): void {
  const sub = params as StreamSubscribeParams;
  const handler = state.screenHandlers.get(streamFeedKey(sub));
  if (handler) admitScreenSubscription(handler, sub.retier !== true);
}

/** `stream.subscribe`. A repeat for a live feed on the same connection (a tier change) updates
 *  that viewer in place: same handler and resourceIndex, capture never restarted. */
export async function subscribeStreamFeed(
  state: StreamFeedState,
  sub: StreamSubscribeParams,
  notify: (payload: StreamTierChangedPayload) => void,
): Promise<StreamSubscribeResult> {
  const feedKey = streamFeedKey(sub);
  const live = state.screenHandlers.get(feedKey);
  const retiered = live && (await streamRetier(sub, state.ws, live, notify));
  if (live && !retiered) {
    streamUnsubscribe(state.ws, feedKey, live, sub.resourceId);
    state.screenHandlers.delete(feedKey);
  }
  const subscription = retiered || (await streamSubscribe(sub, state.ws, sub.slotId, notify));
  state.screenHandlers.set(subscription.key, subscription.handler);
  return {
    ok: true,
    resourceIndex: subscription.resourceIndex,
    protocolVersion: subscription.protocolVersion,
    requestedTier: subscription.requestedTier,
    effectiveTier: subscription.effectiveTier,
  };
}

export const streamRoutes: DomainRouteTable = {
  [Methods.STREAM_SUBSCRIBE]: (p, { state, emit }) =>
    subscribeStreamFeed(state, p as StreamSubscribeParams, (payload) =>
      emit(Events.STREAM_TIER_CHANGED, payload),
    ),
  [Methods.STREAM_UNSUBSCRIBE]: (p, { state }) => {
    const unsub = p as StreamUnsubscribeParams;
    const targetKey = unsub.resourceId ?? unsub.platform;
    for (const [key, handler] of state.screenHandlers) {
      if (!key.startsWith(unsub.slotId + ':')) continue;
      if (targetKey && key !== `${unsub.slotId}:${targetKey}`) continue;
      streamUnsubscribe(state.ws, key, handler, unsub.resourceId);
      state.screenHandlers.delete(key);
    }
    return { ok: true };
  },
  [Methods.STREAM_REQUEST_IDR]: (p, { state }): StreamRequestIdrResult => {
    const handler = state.screenHandlers.get(streamFeedKey(p as StreamRequestIdrParams));
    if (!handler) throw new Error('No active screen stream for this slot on this connection');
    return { ok: true, requested: requestViewerKeyframe(handler) };
  },
  [Methods.SCREEN_THUMBNAIL]: (_p, { state }) => {
    if (!state.thumbnailSubscribed) {
      state.thumbnailSubscribed = true;
      subscribeThumbnails();
    }
    return { thumbnails: getAllThumbnails() };
  },
};
