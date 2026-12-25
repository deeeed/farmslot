import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  type EventFrame,
  isNodeLinkCommand,
  isNodeLinkTerminal,
  NODE_LINK_LIMITS,
  type NodeLinkCommand,
  type NodeLinkCursor,
  NodeLinkFailure,
  type NodeLinkGrant,
  type NodeLinkPrincipal,
  type NodeLinkProcessUpdate,
  type NodeLinkReceipt,
} from '@farmslot/protocol';

import { NodeLinkExecutor } from './executor.js';
import {
  NODE_LINK_CAPABILITIES,
  parseNodeLinkCommandRequest,
  parseNodeLinkCursor,
  parseNodeLinkTerminalSize,
  parseNodeLinkTerminalWrite,
} from './operations.js';
import type { ProcessStream, ProcessUpdate } from './process-stream.js';
import { NodeLinkQueue } from './queue.js';
import { NodeLinkReplay } from './replay.js';
import { parseNodeLinkSettle, settleNodeLinkResource } from './resource-settle.js';
import { NodeLinkStreamWindow } from './stream-window.js';

/** Every character escaped is still well inside a peer's 256 KiB stream window. */
const MAX_FRAME_CHARACTERS = 32 * 1024;

/** What `{"kind":"frame","frame":...}` adds: the gateway counts the whole payload. */
const FRAME_PAYLOAD_OVERHEAD = 25;

const CONTROL_METHODS = new Set([
  'node.link.terminal.resize',
  'node.link.terminal.write',
  'node.link.resource.settle',
]);

interface PendingCommand {
  command: NodeLinkCommand;
  cancelled: boolean;
  started: boolean;
  result: Promise<NodeLinkReceipt>;
}

/** Connection-scoped adapter inside the existing daemon, not another service or socket. */
export class NodeLinkAgent {
  readonly capabilities = NODE_LINK_CAPABILITIES;
  private readonly executor: NodeLinkExecutor;
  private readonly queue = new NodeLinkQueue();
  private readonly streams = new Map<string, ProcessStream>();
  private readonly pending = new Map<string, PendingCommand>();
  /** Stream bytes the gateway accepts for a running command, when it said so. */
  private readonly streamWindows = new Map<string, number>();
  private flushing = false;
  private retired = false;
  private recovery?: Promise<void>;

  constructor(
    root: string,
    nodeId: string,
    principal: NodeLinkPrincipal,
    current: () => boolean,
    /** `encoded` is the event as JSON, when the caller already has it. False: try again later. */
    private readonly publish: (event: EventFrame, encoded?: string) => boolean,
    /** Calls back once a refused event may fit the socket's queue. */
    private readonly whenWritable: (retry: () => void) => void = (retry) =>
      void setTimeout(retry, 20).unref(),
  ) {
    this.executor = new NodeLinkExecutor(
      root,
      nodeId,
      principal,
      current,
      (command, update, signal) => this.output(command, update, signal),
    );
  }

  /** Controls that act on admitted commands instead of admitting one. */
  private handleControl(method: string, value: unknown): unknown {
    if (method === 'node.link.resource.settle')
      return settleNodeLinkResource(parseNodeLinkSettle(value), {
        pending: this.pending,
        unsettled: (resourceId) => this.executor.unsettled(resourceId),
        cancel: (command) => this.handle('node.link.cancel', command),
      });
    if (method === 'node.link.terminal.write') {
      const req = parseNodeLinkTerminalWrite(value);
      return this.executor.writeTerminal(req.command, req.data, req.seq, req.paneId);
    }
    if (
      !value ||
      typeof value !== 'object' ||
      !('command' in value) ||
      !isNodeLinkCommand(value.command) ||
      !('size' in value)
    )
      throw new NodeLinkFailure(
        'INVALID_PARAMS',
        'Resize requires its original command and dimensions.',
      );
    this.executor.resizeTerminal(value.command, parseNodeLinkTerminalSize(value.size));
    return { resized: true };
  }

  async handle(method: string, value: unknown): Promise<unknown> {
    if (this.retired) throw new NodeLinkFailure('STALE_SOCKET', 'Node link is retired.');
    await (this.recovery ??= this.executor.commands.recoverInterrupted());
    if (method === 'node.link.status') return { ready: true, capabilities: this.capabilities };
    if (method === 'node.link.authorize') {
      this.pruneStreams(true);
      return this.executor.bind(value);
    }
    if (CONTROL_METHODS.has(method)) return this.handleControl(method, value);
    if (
      !isNodeLinkCommand(value) &&
      method !== 'node.link.command' &&
      method !== 'node.link.resume' &&
      method !== 'node.link.ack'
    )
      throw new NodeLinkFailure('INVALID_PARAMS', 'Invalid node link command.');
    if (method === 'node.link.command') {
      const request = parseNodeLinkCommandRequest(value);
      const { command, grant } = request;
      this.pruneStreams(grant !== undefined);
      const inline = grant !== undefined && !this.pending.has(command.commandId);
      if (inline) this.bindInline(grant);
      const store = grant ? this.executor.ephemeral : this.executor.commands;
      try {
        this.executor.authorize(command);
      } catch (error) {
        if (inline) this.executor.release(command);
        if (
          error instanceof NodeLinkFailure &&
          (error.code === 'STALE_AUTHORITY' || error.code === 'POLICY_REFUSED') &&
          error.details?.admitted === undefined &&
          !this.pending.has(command.commandId)
        ) {
          const check = await this.executor.commands.checkUnadmitted(command.commandId);
          if (check.unadmitted && !this.pending.has(command.commandId))
            throw new NodeLinkFailure(error.code, error.message, { admitted: false });
          if (!check.unadmitted && check.readError !== undefined) {
            const detail =
              check.readError instanceof Error ? check.readError.message : String(check.readError);
            const failure = new NodeLinkFailure(
              error.code,
              `${error.message} (could not verify non-admission from receipt store: ${detail})`,
            );
            failure.cause = check.readError;
            throw failure;
          }
        }
        throw error;
      }
      const boundGrantRevision = this.executor.grantRevisionFor(command);
      const previous = this.pending.get(command.commandId);
      if (previous) {
        if (!isDeepStrictEqual(previous.command, command))
          throw new NodeLinkFailure(
            'IDEMPOTENCY_CONFLICT',
            'Concurrent command arguments changed.',
          );
        return previous.result;
      }
      const bytes = Buffer.byteLength(JSON.stringify(command));
      const priority =
        request.priority ?? (command.operation.startsWith('file.write') ? 'bulk' : 'interactive');
      const pending: PendingCommand = {
        command,
        cancelled: false,
        started: false,
        result: Promise.resolve<NodeLinkReceipt | undefined>(undefined).then(() =>
          this.queue.run(
            priority,
            bytes,
            command.expiresAt,
            () => {
              pending.started = true;
              return pending.cancelled
                ? store.cancelBeforeAdmission(command)
                : store.execute(command);
            },
            {
              key: command.commandId,
              result: () => store.cancelBeforeAdmission(command),
            },
          ),
        ),
      };
      this.pending.set(command.commandId, pending);
      if (request.streamWindow) this.streamWindows.set(command.commandId, request.streamWindow);
      if (request.stdin !== undefined) this.executor.stdin.set(command.commandId, request.stdin);
      let receipt: NodeLinkReceipt;
      try {
        receipt = await pending.result;
      } catch (error) {
        if (error instanceof NodeLinkFailure && error.details?.admitted === false)
          this.executor.release(command, boundGrantRevision);
        throw error;
      } finally {
        this.streamWindows.delete(command.commandId);
        this.executor.stdin.delete(command.commandId);
        // An inline grant authorizes its one command; no release request follows for it.
        if (grant) this.executor.release(command, boundGrantRevision);
        if (this.pending.get(command.commandId) === pending) this.pending.delete(command.commandId);
      }

      const stream = this.streams.get(command.commandId);
      if (stream) {
        stream.state = receipt.state;
        if (receipt.closeoutConfirmed) {
          stream.settledAt = Date.now();
          stream.grantRevision = boundGrantRevision;
          stream.grantReleased = false;
        }
        this.drain(stream);
      }
      return receipt;
    }
    if (method === 'node.link.release' && isNodeLinkCommand(value)) {
      let receipt: NodeLinkReceipt;
      try {
        receipt = await this.executor.receipts(value.commandId).receipt(value);
      } catch (error) {
        if (!(error instanceof NodeLinkFailure && error.code === 'RECEIPT_UNKNOWN')) throw error;
        this.executor.release(value);
        return { released: true };
      }
      if (
        !receipt.closeoutConfirmed &&
        !(receipt.state === 'failed' && receipt.error?.code === 'OUTCOME_UNKNOWN')
      )
        throw new NodeLinkFailure('OUTCOME_UNKNOWN', 'Cannot release an unsettled command.');
      this.streams.delete(value.commandId);
      this.executor.ephemeral.release(value.commandId);
      this.executor.release(value);
      return { released: true };
    }
    if (method === 'node.link.receipt' && isNodeLinkCommand(value))
      return this.executor.receipts(value.commandId).receipt(value);
    if (method === 'node.link.cancel' && isNodeLinkCommand(value)) {
      this.executor.authorizeCloseout(value);
      const pending = this.pending.get(value.commandId);
      if (pending) {
        if (!isDeepStrictEqual(pending.command, value))
          throw new NodeLinkFailure('IDEMPOTENCY_CONFLICT', 'Cancellation arguments changed.');
        pending.cancelled = true;
        if (await this.queue.cancel(value.commandId))
          return this.executor.receipts(value.commandId).receipt(value);
        if (!pending.started) return pending.result;
      }
      return this.executor.receipts(value.commandId).cancel(value);
    }
    if (method === 'node.link.resume' || method === 'node.link.ack') {
      if (
        !value ||
        typeof value !== 'object' ||
        !('command' in value) ||
        !isNodeLinkCommand(value.command) ||
        !('cursor' in value)
      )
        throw new NodeLinkFailure(
          'INVALID_PARAMS',
          'Stream control requires its authorized command and cursor.',
        );
      if (value.command.operation !== 'process.run' && value.command.operation !== 'task.runtime')
        throw new NodeLinkFailure('UNSUPPORTED_OPERATION', 'Command has no process stream.');
      const cursor = parseNodeLinkCursor(value.cursor);
      if (method === 'node.link.resume')
        return (await this.authorizedSource(value.command)).journal.resume(cursor);
      return { acknowledged: await this.acknowledge(value.command, cursor) };
    }
    throw new NodeLinkFailure('UNSUPPORTED_OPERATION', 'Unknown node link method.');
  }

  async retire(): Promise<void> {
    this.retired = true;
    this.queue.retire();
    for (const source of this.streams.values())
      for (const waiter of source.waiters.splice(0))
        waiter.reject(new NodeLinkFailure('STALE_SOCKET', 'Output source retired.'));
    await this.executor.retire();
    this.streams.clear();
  }

  /** Capacity is a refusal before admission: the gateway retries on the durable path. */
  private bindInline(grant: NodeLinkGrant): void {
    try {
      this.executor.bind(grant);
    } catch (error) {
      if (!(error instanceof NodeLinkFailure)) throw error;
      throw new NodeLinkFailure(error.code, error.message, { admitted: false });
    }
  }

  private pruneStreams(reclaimGrants: boolean): void {
    for (const [id, stream] of this.streams) {
      if (!stream.settledAt || stream.waiters.length) continue;
      const expired = Date.now() - stream.settledAt >= 60_000;
      const streamsFull = this.streams.size >= NODE_LINK_LIMITS.inFlight;
      const grantsFull = reclaimGrants && this.executor.grantCount() >= NODE_LINK_LIMITS.inFlight;
      if (!expired && !streamsFull && !grantsFull) continue;
      // Free only the original grant binding once settled under pressure; never revoke a
      // newer grant refreshed by a later authorize, and keep unacked streams until ACK/eviction.
      if (!stream.grantReleased && stream.grantRevision !== undefined) {
        this.executor.release(stream.command, stream.grantRevision);
        stream.grantReleased = true;
      }
      if (expired || streamsFull || stream.acknowledged >= stream.journal.cursor.offset) {
        this.streams.delete(id);
      }
    }
  }

  private async authorizedSource(command: NodeLinkCommand): Promise<ProcessStream> {
    const receipt = await this.executor.receipts(command.commandId).receipt(command);
    const source = this.source(command);
    source.state = receipt.state;
    return source;
  }

  /**
   * The open stream vouches for an acknowledgment, which comes with nearly every frame. A late one
   * never opens a stream again: once its command settled, nothing waits for it.
   */
  private async acknowledge(command: NodeLinkCommand, cursor: NodeLinkCursor): Promise<number> {
    const source = this.streams.get(command.commandId);
    if (!source || !isDeepStrictEqual(source.command, command)) {
      const receipt = await this.executor.receipts(command.commandId).receipt(command);
      if (isNodeLinkTerminal(receipt.state)) return cursor.offset;
      throw new NodeLinkFailure('INVALID_CURSOR', 'The command has no stream to acknowledge.');
    }
    this.executor.authorizeCloseout(command);
    if (
      cursor.streamId !== source.sent.streamId ||
      cursor.incarnation !== source.sent.incarnation ||
      cursor.offset < source.acknowledged ||
      cursor.offset > source.sent.offset
    )
      throw new NodeLinkFailure('INVALID_CURSOR', 'Acknowledgment is not in the sent stream.');
    source.acknowledged = cursor.offset;
    source.window.acknowledged(cursor.offset);
    this.drain(source);
    return source.acknowledged;
  }

  private source(command: NodeLinkCommand): ProcessStream {
    const existing = this.streams.get(command.commandId);
    if (existing) return existing;
    if (this.streams.size >= NODE_LINK_LIMITS.inFlight)
      throw new NodeLinkFailure(
        'CAPACITY',
        'Stream capacity reached; release a settled stream first.',
      );
    const id = createHash('sha256').update(command.commandId).digest('hex');
    const journal = new NodeLinkReplay<ProcessUpdate>(
      id,
      command.target,
      command.authority,
      () => ({
        kind: 'snapshot',
        commandId: command.commandId,
        text: source.tail,
        omittedCharacters: source.omitted,
        ...(source.state ? { state: source.state } : {}),
      }),
    );
    const source: ProcessStream = {
      command,
      journal,
      sent: journal.cursor,
      acknowledged: 0,
      window: new NodeLinkStreamWindow(this.streamWindows.get(command.commandId)),
      tail: '',
      omitted: 0,
      outputQueue: Promise.resolve(),
      waiters: [],
    };
    this.streams.set(command.commandId, source);
    return source;
  }

  private output(
    command: NodeLinkCommand,
    update: NodeLinkProcessUpdate,
    signal: AbortSignal,
  ): Promise<void> {
    const source = this.source(command);
    // Serialize stream appends per command so backpressure waits on one chunk can never
    // let a subsequent stdout/stderr chunk interleave its 8 KB slices out of order.
    const run = source.outputQueue.then(() => this.appendOutput(source, command, update, signal));
    source.outputQueue = run.catch(() => undefined);
    return run;
  }

  private async appendOutput(
    source: ProcessStream,
    command: NodeLinkCommand,
    update: NodeLinkProcessUpdate,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    if (update.kind === 'started') {
      source.journal.append({ ...update, commandId: command.commandId });
      this.drain(source);
      return;
    }
    const { stream, text: data } = update;
    for (let offset = 0; offset < data.length; ) {
      let end = Math.min(data.length, offset + MAX_FRAME_CHARACTERS);
      if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1])) end--;
      const text = data.slice(offset, end);
      const combined = source.tail + text;
      source.omitted += Math.max(0, combined.length - 8000);
      source.tail = combined.slice(-8000);
      source.journal.append({ kind: 'output', stream, text, commandId: command.commandId });
      const through = source.journal.cursor.offset;
      this.drain(source);
      signal.throwIfAborted();
      if (source.sent.offset < through)
        await new Promise<void>((resolve, reject) => {
          const waiter = {
            offset: through,
            resolve: () => {
              signal.removeEventListener('abort', abort);
              resolve();
            },
            reject: (error: unknown) => {
              signal.removeEventListener('abort', abort);
              reject(error);
            },
          };
          const abort = () => {
            source.waiters = source.waiters.filter((pending) => pending !== waiter);
            waiter.reject(signal.reason);
          };
          source.waiters.push(waiter);
          signal.addEventListener('abort', abort, { once: true });
          if (signal.aborted) abort();
        });
      offset = end;
    }
  }

  private delivered(source: ProcessStream): void {
    const pending = source.waiters;
    source.waiters = [];
    for (const waiter of pending) {
      if (waiter.offset <= source.sent.offset) waiter.resolve();
      else source.waiters.push(waiter);
    }
  }

  private drain(source: ProcessStream): void {
    if (this.retired) return;
    const next = source.journal.after(source.sent);
    if (!Array.isArray(next)) {
      const payload = { commandId: source.command.commandId, ...next };
      const bytes = Buffer.byteLength(JSON.stringify(payload));
      if (this.publish({ type: 'event', event: 'node.link.stream', payload })) {
        source.sent = next.cursor;
        this.delivered(source);
        source.window.reset();
        source.window.sent(next.cursor.offset, bytes);
      } else this.schedule();
      return;
    }
    for (const { frame, json, bytes: frameBytes } of next) {
      const bytes = frameBytes + FRAME_PAYLOAD_OVERHEAD;
      if (!source.window.admits(bytes)) return;
      const payload = { kind: 'frame', frame };
      const encoded = `{"type":"event","event":"node.link.stream","payload":{"kind":"frame","frame":${json}}}`;
      if (!this.publish({ type: 'event', event: 'node.link.stream', payload }, encoded)) {
        this.schedule();
        return;
      }
      source.window.sent(frame.offset, bytes);
      source.sent = {
        streamId: frame.streamId,
        incarnation: frame.incarnation,
        offset: frame.offset,
      };
      this.delivered(source);
    }
  }

  private schedule(): void {
    if (this.flushing || this.retired) return;
    this.flushing = true;
    this.whenWritable(() => {
      this.flushing = false;
      for (const source of this.streams.values()) this.drain(source);
    });
  }
}
