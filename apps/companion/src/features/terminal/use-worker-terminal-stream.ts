import { type RefObject, useCallback, useEffect, useRef } from 'react';

import { Methods, type TerminalData, type TmuxWorkerRef } from '@farmslot/protocol';

import type { GatewayClient } from '../../lib/gateway-client';

const TERMINAL_DATA_EVENT = 'terminal.data';

export interface WorkerTerminalStreamEvents {
  onData: (data: string) => void;
  onLive: () => void;
  onError: (error: unknown) => void;
}

/** The stream part of what a development proof reads back. */
export interface WorkerTerminalStreamProof {
  stream: 'connecting' | 'live';
  subscriptionStarts: number;
}

/**
 * Streams one worker pane while connected. The returned function asks for a full repaint, for a
 * renderer that took over mid-stream. Unlike a snapshot, the repaint is part of the stream, so it
 * cannot overwrite newer output.
 */
export function useWorkerTerminalStream(
  client: Pick<GatewayClient, 'request' | 'subscribe'> | null,
  connected: boolean,
  worker: TmuxWorkerRef | null,
  events: WorkerTerminalStreamEvents,
  proof?: RefObject<WorkerTerminalStreamProof>,
): () => void {
  const eventsRef = useRef(events);
  eventsRef.current = events;
  const subscribeAgainRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!client || !connected || !worker) return;
    let mounted = true;
    if (proof) proof.current.stream = 'connecting';
    const unsub = client.subscribe(TERMINAL_DATA_EVENT, (payload) => {
      const data = payload as TerminalData;
      if (!mounted) return;
      if (data.worker?.nodeId !== worker.nodeId || data.worker?.target !== worker.target) return;
      eventsRef.current.onData(data.data);
    });
    const subscribe = async () => {
      if (!mounted) return;
      if (proof) proof.current.subscriptionStarts++;
      try {
        await client.request(Methods.TERMINAL_WORKER_SUBSCRIBE, { worker }, 10_000);
        if (!mounted) return;
        if (proof) proof.current.stream = 'live';
        eventsRef.current.onLive();
      } catch (error) {
        // A subscription that was replaced or closed has no screen left to report to.
        if (mounted) eventsRef.current.onError(error);
      }
    };
    let last = subscribe();
    // Subscribing over a live subscription keeps its PTY and size, and the gateway repaints.
    // Unsubscribing first, or overtaking a subscribe still in flight, would leave the PTY without
    // a viewer for a moment, and the gateway would replace it with one of the default size.
    subscribeAgainRef.current = () => {
      last = last.then(subscribe);
    };
    return () => {
      mounted = false;
      subscribeAgainRef.current = null;
      if (proof) proof.current.stream = 'connecting';
      unsub();
      client.request(Methods.TERMINAL_WORKER_UNSUBSCRIBE, { worker }, 5_000).catch((err: Error) => {
        // Unsubscribe can race with tmux pane teardown; after unmount there is no visible
        // worker terminal state to update, and socket cleanup releases handlers too.
        console.warn(`[terminal-worker] unsubscribe failed for ${worker.target}: ${err.message}`);
      });
    };
  }, [client, connected, proof, worker]);
  // Not subscribed: the next subscription paints the whole screen anyway.
  return useCallback(() => subscribeAgainRef.current?.(), []);
}
