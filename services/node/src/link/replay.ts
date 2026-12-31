import { randomUUID } from 'node:crypto';

import {
  NODE_LINK_LIMITS,
  type NodeLinkAuthority,
  type NodeLinkCursor,
  NodeLinkFailure,
  type NodeLinkResumeResult,
  type NodeLinkStreamFrame,
  type NodeLinkTarget,
} from '@farmslot/protocol';

/** Serialized once: a frame is measured, sent and retained as the same text. */
export interface RetainedFrame<Payload> {
  frame: NodeLinkStreamFrame<Payload>;
  json: string;
  bytes: number;
}

/** What a reader that fell behind gets instead of frames, measured once as it is sent. */
export interface ReplayReset<Payload> {
  reset: Extract<NodeLinkResumeResult<Payload>, { kind: 'reset' }>;
  json: string;
  bytes: number;
}

/** The reset addressed to its command, written around the text it was measured as. */
export function resetPayload<Payload>(
  commandId: string,
  { reset, json, bytes }: ReplayReset<Payload>,
) {
  const head = `{"commandId":${JSON.stringify(commandId)},`;
  return {
    payload: { commandId, ...reset },
    json: head + json.slice(1),
    bytes: Buffer.byteLength(head) + bytes - 1,
  };
}

/** The producer indexes each committed unit once; resume never scans a journal. */
export class NodeLinkReplay<Payload> {
  private readonly frames = new Map<number, RetainedFrame<Payload>>();
  private offset = 0;
  private bytes = 0;
  readonly incarnation = randomUUID();

  private readonly target: NodeLinkTarget;
  private readonly authority: NodeLinkAuthority;

  constructor(
    readonly streamId: string,
    target: NodeLinkTarget,
    authority: NodeLinkAuthority,
    /** Builds a new value each time; the reset keeps it as it is. */
    private readonly snapshot: () => Payload,
    private readonly limit = NODE_LINK_LIMITS.streamBytes,
  ) {
    this.target = structuredClone(target);
    this.authority = structuredClone(authority);
  }

  get retainedBytes(): number {
    return this.bytes;
  }
  get retainedFrames(): number {
    return this.frames.size;
  }
  get cursor(): NodeLinkCursor {
    return { streamId: this.streamId, incarnation: this.incarnation, offset: this.offset };
  }

  /** The journal keeps `payload`; the caller must not change it afterwards. */
  append(payload: Payload): NodeLinkStreamFrame<Payload> {
    const frame = this.tryAppend(payload, this.limit);
    if (!frame)
      throw new NodeLinkFailure('FRAME_TOO_LARGE', 'Stream unit requires bounded producer chunks.');
    return frame;
  }

  /** Appends nothing when the serialized frame is larger than `maxBytes`. */
  tryAppend(payload: Payload, maxBytes: number): NodeLinkStreamFrame<Payload> | undefined {
    const frame: NodeLinkStreamFrame<Payload> = {
      ...this.cursor,
      offset: this.offset + 1,
      target: this.target,
      authority: this.authority,
      payload,
    };
    const json = JSON.stringify(frame);
    const bytes = Buffer.byteLength(json);
    if (bytes > maxBytes) return undefined;
    this.offset++;
    this.frames.set(this.offset, { frame, json, bytes });
    this.bytes += bytes;
    while (this.bytes > this.limit) {
      const first = this.frames.keys().next().value;
      if (first === undefined) break;
      const removed = this.frames.get(first);
      if (!removed) throw new Error('Missing indexed stream frame');
      this.frames.delete(first);
      this.bytes -= removed.bytes;
    }
    return frame;
  }

  resume(cursor: NodeLinkCursor): NodeLinkResumeResult<Payload> {
    const next = this.after(cursor);
    if (!Array.isArray(next)) return next.reset;
    return { kind: 'replay', frames: next.map(({ frame }) => frame), cursor: this.cursor };
  }

  /** The retained frames after `cursor`, or the reset a reader that fell behind needs. */
  after(cursor: NodeLinkCursor): RetainedFrame<Payload>[] | ReplayReset<Payload> {
    if (cursor.streamId !== this.streamId || cursor.incarnation !== this.incarnation)
      return this.reset('source-replaced');
    if (!Number.isSafeInteger(cursor.offset) || cursor.offset < 0 || cursor.offset > this.offset)
      throw new NodeLinkFailure('INVALID_CURSOR', 'Stream cursor is outside the source range.');
    if (cursor.offset === this.offset) return [];
    const first = this.frames.keys().next().value;
    if (first === undefined || cursor.offset < first - 1) return this.reset('expired');
    const frames: RetainedFrame<Payload>[] = [];
    for (let offset = cursor.offset + 1; offset <= this.offset; offset++) {
      const retained = this.frames.get(offset);
      if (!retained) return this.reset('gap');
      frames.push(retained);
    }
    return frames;
  }

  private reset(reason: 'expired' | 'gap' | 'source-replaced'): ReplayReset<Payload> {
    const reset = {
      kind: 'reset' as const,
      reason,
      snapshot: this.snapshot(),
      cursor: this.cursor,
    };
    const json = JSON.stringify(reset);
    const bytes = Buffer.byteLength(json);
    if (bytes > NODE_LINK_LIMITS.frameBytes)
      throw new NodeLinkFailure(
        'SNAPSHOT_TOO_LARGE',
        'Source cannot supply a bounded resynchronization snapshot.',
      );
    return { reset, json, bytes };
  }
}

/** Advance only contiguous applied frames. A duplicate never advances credit. */
export function appliedNodeLinkCursor(
  cursor: NodeLinkCursor,
  frame: NodeLinkCursor,
): NodeLinkCursor {
  if (cursor.streamId !== frame.streamId || cursor.incarnation !== frame.incarnation)
    throw new NodeLinkFailure(
      'SOURCE_REPLACED',
      'Replace the projection from an authorized snapshot.',
    );
  if (frame.offset <= cursor.offset) return cursor;
  if (frame.offset !== cursor.offset + 1)
    throw new NodeLinkFailure('STREAM_GAP', 'Resume from the last contiguous applied offset.');
  return { ...frame };
}
