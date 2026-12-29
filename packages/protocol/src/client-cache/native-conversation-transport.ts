import type {
  NativeConversationWirePayload,
  NativeSessionReadResult,
  NativeSessionSubscribeResult,
} from '../rpc/native-session.js';
import { Methods } from '../rpc/registry.js';
import { Events } from '../transport/events.js';

import type { NativeConversationTransport } from './native-conversation.js';
import { NATIVE_CONVERSATION_TIMEOUT_MS } from './native-history-params.js';
import type { ResourceReadResult } from './types.js';

/** What a gateway client needs for its conversations; its own reads apply the same deadline. */
export interface NativeConversationClient {
  request<T>(method: string, params: unknown, timeoutMs?: number): Promise<T>;
  requestResource<T>(
    method: typeof Methods.NATIVE_SESSION_READ,
    params: unknown,
  ): Promise<ResourceReadResult<T>>;
  subscribe(event: string, listener: (payload: unknown) => void): () => void;
}

/** The conversation transport of Command Center and Companion. */
export function createNativeConversationTransport(
  client: NativeConversationClient,
): NativeConversationTransport {
  return {
    readPage: async (params) =>
      (await client.requestResource<NativeSessionReadResult>(Methods.NATIVE_SESSION_READ, params))
        .data,
    subscribe: (params) =>
      client.request<NativeSessionSubscribeResult>(
        Methods.NATIVE_SESSION_SUBSCRIBE,
        params,
        NATIVE_CONVERSATION_TIMEOUT_MS,
      ),
    unsubscribe: (subscriptionId) =>
      client.request(Methods.NATIVE_SESSION_UNSUBSCRIBE, { subscriptionId }),
    onDelta: (listener) =>
      client.subscribe(Events.NATIVE_SESSION_DELTA, (payload) =>
        listener(payload as NativeConversationWirePayload),
      ),
  };
}
