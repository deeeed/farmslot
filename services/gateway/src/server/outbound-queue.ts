// outbound-queue.ts — Per-socket control-over-data priority scheduler for gateway WebSockets
import { WebSocket } from 'ws';

import { Events } from '@farmslot/protocol';

import { eventFrameText, wirePayload } from './event-frame.js';
import { eventSendOptions } from './wire-secrets.js';

export type OutboundPriority = 'control' | 'event' | 'bulk';

export interface OutboundSendOptions {
  compress?: boolean;
}

export interface OutboundSocket {
  readonly readyState: number;
  send(data: string, cb?: (error?: Error) => void): void;
  send(data: string, options: OutboundSendOptions, cb?: (error?: Error) => void): void;
  terminate?(): void;
}

interface OutboundItem {
  data: string;
  options?: OutboundSendOptions;
  onSent?: (error?: Error) => void;
}

class FifoQueue<T> {
  private items: T[] = [];
  private head = 0;

  get size(): number {
    return this.items.length - this.head;
  }

  push(item: T): void {
    this.items.push(item);
  }

  shift(): T | undefined {
    if (this.head >= this.items.length) return undefined;
    const item = this.items[this.head++];
    if (this.head === this.items.length) {
      this.items.length = 0;
      this.head = 0;
    } else if (this.head > 64 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return item;
  }

  clear(): T[] {
    const remaining = this.head < this.items.length ? this.items.slice(this.head) : [];
    this.items.length = 0;
    this.head = 0;
    return remaining;
  }
}

/**
 * Keeps bulk `terminal.data` bursts from filling `ws`'s internal FIFO/deflate queue so RPC
 * responses (`auth.*`, `gateway.ping`, interactive clicks) and control events always jump ahead.
 *
 * At most one bulk frame is in flight in `ws.send()` at a time; queued bulk frames wait here until
 * the in-flight frame finishes and all higher-priority frames have drained.
 */
class SocketOutboundQueue {
  private readonly eventQueue = new FifoQueue<OutboundItem>();
  private readonly bulkQueue = new FifoQueue<OutboundItem>();
  private controlInFlight = 0;
  private eventInFlight = 0;
  private bulkInFlight = 0;

  constructor(private readonly ws: OutboundSocket) {}

  send(
    priority: OutboundPriority,
    data: string,
    options?: OutboundSendOptions,
    onSent?: (error?: Error) => void,
  ): void {
    if (this.ws.readyState !== WebSocket.OPEN) {
      onSent?.(new Error('WebSocket is not open'));
      return;
    }
    if (priority === 'control') {
      // Never wait behind queued bulk data: write immediately so ws puts this frame right behind
      // at most one in-flight bulk chunk (and ahead of the entire bulk backlog).
      this.writeControl(data, options, onSent);
      return;
    }
    if (priority === 'event') {
      if (
        this.controlInFlight === 0 &&
        this.bulkInFlight === 0 &&
        this.eventQueue.size === 0 &&
        this.bulkQueue.size === 0
      ) {
        this.writeDirect(data, options, onSent);
        return;
      }
      this.eventQueue.push({ data, options, onSent });
      this.drain();
      return;
    }
    if (
      this.bulkInFlight === 0 &&
      this.controlInFlight === 0 &&
      this.eventInFlight === 0 &&
      this.eventQueue.size === 0 &&
      this.bulkQueue.size === 0
    ) {
      this.writeBulk({ data, options, onSent });
      return;
    }
    this.bulkQueue.push({ data, options, onSent });
    this.drain();
  }

  clear(): void {
    const dropped = [...this.eventQueue.clear(), ...this.bulkQueue.clear()];
    const error = new Error('WebSocket closed');
    for (const item of dropped) item.onSent?.(error);
  }

  private writeControl(
    data: string,
    options?: OutboundSendOptions,
    onSent?: (error?: Error) => void,
  ): void {
    // Fast path when no bulk traffic is active: preserve synchronous ws.send semantics without
    // requiring mock sockets in unit tests to invoke completion callbacks.
    if (this.bulkInFlight === 0 && this.bulkQueue.size === 0 && this.eventQueue.size === 0) {
      this.writeDirect(data, options, onSent);
      return;
    }
    this.controlInFlight++;
    this.writeWithCallback(data, options, (error) => {
      this.controlInFlight = Math.max(0, this.controlInFlight - 1);
      if (error && !onSent) {
        this.failClosed();
        return;
      }
      onSent?.(error);
      this.drain();
    });
  }

  private writeBulk(item: OutboundItem): void {
    this.bulkInFlight++;
    this.writeWithCallback(item.data, item.options, (error) => {
      this.bulkInFlight = Math.max(0, this.bulkInFlight - 1);
      if (error && !item.onSent) {
        this.failClosed();
        return;
      }
      item.onSent?.(error);
      this.drain();
    });
  }

  private writeEvent(item: OutboundItem): void {
    this.eventInFlight++;
    this.writeWithCallback(item.data, item.options, (error) => {
      this.eventInFlight = Math.max(0, this.eventInFlight - 1);
      if (error && !item.onSent) {
        this.failClosed();
        return;
      }
      item.onSent?.(error);
      this.drain();
    });
  }

  private failClosed(): void {
    this.clear();
    this.ws.terminate?.();
  }

  private drain(): void {
    if (this.ws.readyState !== WebSocket.OPEN) {
      this.clear();
      return;
    }
    while (this.controlInFlight === 0 && this.eventQueue.size > 0) {
      const nextEvent = this.eventQueue.shift()!;
      this.writeEvent(nextEvent);
    }
    if (
      this.controlInFlight === 0 &&
      this.eventInFlight === 0 &&
      this.eventQueue.size === 0 &&
      this.bulkInFlight === 0 &&
      this.bulkQueue.size > 0
    ) {
      this.writeBulk(this.bulkQueue.shift()!);
    }
  }

  private writeDirect(
    data: string,
    options?: OutboundSendOptions,
    onSent?: (error?: Error) => void,
  ): void {
    if (options !== undefined && onSent !== undefined) {
      this.ws.send(data, options, onSent);
    } else if (options !== undefined) {
      this.ws.send(data, options);
    } else if (onSent !== undefined) {
      this.ws.send(data, onSent);
    } else {
      this.ws.send(data);
    }
  }

  private writeWithCallback(
    data: string,
    options: OutboundSendOptions | undefined,
    done: (error?: Error) => void,
  ): void {
    let finished = false;
    const settle = (error?: Error) => {
      if (finished) return;
      finished = true;
      done(error);
    };
    try {
      if (options !== undefined) this.ws.send(data, options, settle);
      else this.ws.send(data, settle);
    } catch (error) {
      settle(error instanceof Error ? error : new Error(String(error)));
    }
  }
}

const queues = new WeakMap<OutboundSocket, SocketOutboundQueue>();

function queueFor(ws: OutboundSocket): SocketOutboundQueue {
  let queue = queues.get(ws);
  if (!queue) {
    queue = new SocketOutboundQueue(ws);
    queues.set(ws, queue);
  }
  return queue;
}

export function sendOutboundFrame(
  ws: OutboundSocket,
  priority: OutboundPriority,
  data: string,
  options?: OutboundSendOptions,
  onSent?: (error?: Error) => void,
): void {
  queueFor(ws).send(priority, data, options, onSent);
}

export function clearOutboundQueue(ws: OutboundSocket): void {
  queues.get(ws)?.clear();
  queues.delete(ws);
}

export function sendEventFrame(
  ws: OutboundSocket,
  event: string,
  payload: unknown,
  seq: number,
  sent?: () => void,
): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  const text = eventFrameText(event, wirePayload(event, payload), seq);
  // Keep terminal.exited strictly ordered behind terminal.data so clients never unsubscribe before final output arrives.
  const priority: OutboundPriority =
    event === Events.TERMINAL_DATA || event === Events.TERMINAL_EXITED ? 'bulk' : 'event';
  sendOutboundFrame(ws, priority, text, eventSendOptions(event), sent && (() => sent()));
}
