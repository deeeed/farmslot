// Answers `native.session.list` with only what changed since the list its reader holds.
import { hash } from 'node:crypto';

import {
  Methods,
  type NativeSessionListDelta,
  type NativeSessionListReply,
  type NativeSessionListResult,
  type Principal,
  type RequestFrame,
  sessionListCheck,
  sessionRowMark,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';

/** One list as a reader got it: who read it, and a digest of each row in order. */
interface SentList {
  scope: string;
  rows: readonly string[];
}

const digest = (text: string) => hash('sha256', text, 'base64url');

/** The steps from `held` to `rows`, by row digest, and the indexes of the rows `held` lacks. */
function listSteps(held: readonly string[], rows: readonly string[]) {
  const order: NativeSessionListDelta['order'] = [];
  const missing: number[] = [];
  const positions = new Map(held.map((row, index) => [row, index]));
  let next = 0;
  rows.forEach((row, index) => {
    const last = order.length - 1;
    const step = order[last];
    // Equal rows are interchangeable; the one after the last copy extends that copy.
    const at = next < held.length && held[next] === row ? next : positions.get(row);
    if (at === undefined) {
      missing.push(index);
      if (typeof step === 'number') order[last] = step + 1;
      else order.push(1);
      return;
    }
    if (Array.isArray(step) && at === next) step[1]++;
    else order.push([at, 1]);
    next = at + 1;
  });
  return { order, missing };
}

/**
 * The lists last sent to delta readers, least recently used first. A revision is a digest of the
 * list, the reader and its filter. One that is not held here gets the full list: another reader's,
 * one from before a restart, or one dropped by either bound.
 */
export class SessionListRevisions {
  private readonly sent = new Map<string, SentList>();
  private heldRows = 0;

  constructor(private readonly limits = { lists: 256, rows: 200_000 }) {}

  get size(): { lists: number; rows: number } {
    return { lists: this.sent.size, rows: this.heldRows };
  }

  reply(
    reader: string,
    since: string | null,
    list: NativeSessionListResult,
  ): NativeSessionListReply {
    const { sessions, ...rest } = list;
    const scope = digest(reader);
    const marks: string[] = [];
    let rows: readonly string[] = sessions.map((session) => {
      const json = JSON.stringify(session);
      marks.push(sessionRowMark(session, json));
      return digest(json);
    });
    const revision = `${digest(JSON.stringify([scope, rest, rows]))}.${sessionListCheck(marks)}`;
    const known = since === null ? undefined : this.sent.get(since);
    const held = known?.scope === scope ? known : undefined;
    if (!held || since === null) {
      this.remember(revision, { scope, rows });
      return { ...list, revision };
    }
    this.remember(since, held);
    const { order, missing } = listSteps(held.rows, rows);
    if (revision !== since) {
      // Unchanged rows share the held list's strings, so one more revision costs a pointer a row.
      let row = 0;
      const shared = [...rows];
      for (const step of order) {
        if (typeof step === 'number') row += step;
        else
          for (let index = 0; index < step[1]; index++) shared[row++] = held.rows[step[0] + index];
      }
      rows = shared;
      this.remember(revision, { scope, rows });
    }
    return {
      ...rest,
      revision,
      delta: { from: since, rows: missing.map((index) => sessions[index]), order },
    };
  }

  private remember(revision: string, list: SentList): void {
    this.forget(revision);
    this.sent.set(revision, list);
    this.heldRows += list.rows.length;
    for (const oldest of this.sent.keys()) {
      if (this.sent.size <= this.limits.lists && this.heldRows <= this.limits.rows) return;
      this.forget(oldest);
    }
  }

  private forget(revision: string): void {
    this.heldRows -= this.sent.get(revision)?.rows.length ?? 0;
    this.sent.delete(revision);
  }
}

const revisions = new SessionListRevisions();

/**
 * The payload to send for `frame`: a list for a reader that asked with `since`, reduced to what
 * changed. It runs last, on the list this reader may see now, so what it no longer sees is absent
 * from the steps and never named.
 */
export function sessionListReply(
  frame: RequestFrame,
  reader: Principal | undefined,
  payload: unknown,
): unknown {
  if (frame.method !== Methods.NATIVE_SESSION_LIST || !reader) return payload;
  // The router reads omitted and null params as none.
  const { since, ...target } = (frame.params ?? {}) as Record<string, unknown>;
  if (since === undefined) return payload;
  if (since !== null && typeof since !== 'string')
    throw new GatewayMethodError('INVALID_PARAMS', 'since must be a session list revision or null');
  return revisions.reply(
    JSON.stringify([reader.id, reader.generation ?? 0, target]),
    since,
    payload as NativeSessionListResult,
  );
}
