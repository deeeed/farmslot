import { WebSocket } from 'ws';

import {
  type NativeConversationInitial,
  type NativeConversationUpdate,
  NODE_LINK_LIMITS,
} from '@farmslot/protocol';

interface ConversationSource {
  subscribe(
    deliver: (update: NativeConversationUpdate) => void,
  ): Promise<{ initial: NativeConversationInitial; activate(): void }>;
  unsubscribe(): void;
}

/**
 * Streams one conversation to the gateway over the node's only link, which every other chat,
 * command and watch on this machine shares. Each first page may be almost 1 MiB, so the budget is
 * the link's queue, not one page, and going over it ends this stream only. Closing the link
 * instead would drop everything, and the same chats would fill it again on reconnect.
 */
export async function streamNativeConversation(options: {
  id: string;
  socket: WebSocket;
  /** Whether this socket is still the node's gateway link. */
  current(): boolean;
  source: ConversationSource;
  respond(initial: NativeConversationInitial): void;
}): Promise<void> {
  const { id, socket, source } = options;
  const live = () => options.current() && socket.readyState === WebSocket.OPEN;
  const fits = (frame: string) =>
    socket.bufferedAmount + Buffer.byteLength(frame) <= NODE_LINK_LIMITS.queuedBytes;
  const event = (update: NativeConversationUpdate) =>
    JSON.stringify({
      type: 'event',
      event: 'node.native.conversation',
      payload: { ...update, subscriptionId: id },
    });
  const stream = await source.subscribe((update) => {
    if (!live()) {
      source.unsubscribe();
      return;
    }
    const frame = event(update);
    if (fits(frame)) {
      socket.send(frame);
      return;
    }
    source.unsubscribe();
    // A few bytes, so they go out whatever is queued: the gateway must learn the stream ended.
    socket.send(event({ kind: 'terminal', reason: 'resync-required' }));
  });
  if (!live()) {
    source.unsubscribe();
    return;
  }
  if (!fits(JSON.stringify(stream.initial))) {
    source.unsubscribe();
    throw Object.assign(new Error('The node link is too busy to open this conversation'), {
      code: 'NATIVE_SOURCE_UNAVAILABLE',
    });
  }
  options.respond(stream.initial);
  stream.activate();
}
