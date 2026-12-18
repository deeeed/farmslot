// stream.ts — Screen stream and thumbnail subscription routes

import {
  Events,
  Methods,
  type StreamRequestIdrParams,
  type StreamRequestIdrResult,
  type StreamSubscribeParams,
  type StreamSubscribeResult,
  type StreamUnsubscribeParams,
} from '@farmslot/protocol';

import { streamFeedKey, streamSubscribe, streamUnsubscribe } from '../../methods/stream-feed.js';
import { getAllThumbnails, subscribeThumbnails } from '../../observability/thumbnail-cache.js';
import { admitScreenSubscription, requestViewerKeyframe } from '../../runtime/screen-session.js';
import type { ClientState } from '../client-state.js';

import type { DomainRouteTable } from './types.js';

/** Called once the `stream.subscribe` response was sent: frames for it may flow from now on, so
 *  the browser always holds its resourceIndex before the first binary frame (ADR-081 §3.4). */
export function activateStreamSubscription(state: ClientState, params: unknown): void {
  const handler = state.screenHandlers.get(streamFeedKey(params as StreamSubscribeParams));
  if (handler) admitScreenSubscription(handler);
}

export const streamRoutes: DomainRouteTable = {
  [Methods.STREAM_SUBSCRIBE]: async (p, { state, emit }): Promise<StreamSubscribeResult> => {
    const sub = p as StreamSubscribeParams;
    const feedKey = streamFeedKey(sub);
    const oldScreenHandler = state.screenHandlers.get(feedKey);
    if (oldScreenHandler) {
      streamUnsubscribe(state.ws, feedKey, oldScreenHandler, sub.resourceId);
      state.screenHandlers.delete(feedKey);
    }
    const subscription = await streamSubscribe(sub, state.ws, sub.slotId, (payload) =>
      emit(Events.STREAM_TIER_CHANGED, payload),
    );
    state.screenHandlers.set(subscription.key, subscription.handler);
    return {
      ok: true,
      resourceIndex: subscription.resourceIndex,
      protocolVersion: subscription.protocolVersion,
      requestedTier: subscription.requestedTier,
      effectiveTier: subscription.effectiveTier,
    };
  },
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
