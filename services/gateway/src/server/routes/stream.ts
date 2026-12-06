// stream.ts — Screen stream and thumbnail subscription routes

import {
  Methods,
  type StreamSubscribeParams,
  type StreamUnsubscribeParams,
} from '@farmslot/protocol';

import { streamSubscribe, streamUnsubscribe } from '../../methods/stream-feed.js';
import { getAllThumbnails, subscribeThumbnails } from '../../observability/thumbnail-cache.js';

import type { DomainRouteTable } from './types.js';

export const streamRoutes: DomainRouteTable = {
  [Methods.STREAM_SUBSCRIBE]: async (p, { state }) => {
    const sub = p as StreamSubscribeParams;
    const feedKey = `${sub.slotId}:${sub.resourceId ?? sub.platform ?? 'auto'}`;
    const oldScreenHandler = state.screenHandlers.get(feedKey);
    if (oldScreenHandler) {
      streamUnsubscribe(state.ws, feedKey, oldScreenHandler, sub.resourceId);
      state.screenHandlers.delete(feedKey);
    }
    const { handler, key, resourceIndex } = await streamSubscribe(sub, state.ws, sub.slotId);
    state.screenHandlers.set(key, handler);
    return { ok: true, resourceIndex };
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
  [Methods.SCREEN_THUMBNAIL]: (_p, { state }) => {
    if (!state.thumbnailSubscribed) {
      state.thumbnailSubscribed = true;
      subscribeThumbnails();
    }
    return { thumbnails: getAllThumbnails() };
  },
};
