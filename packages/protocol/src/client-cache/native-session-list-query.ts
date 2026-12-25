import {
  type NativeSessionListParams,
  type NativeSessionListReply,
  type NativeSessionListResult,
  sessionListCheck,
  sessionRowMark,
} from '../rpc/native-session-list.js';

import type { ResourceReadResult } from './types.js';

type Rows = NativeSessionListResult['sessions'];

/** A merge keeps unchanged rows, so only new ones are measured again. */
const marks = new WeakMap<Rows[number], string>();

/** Whether these are the rows `revision` names. A restored list can be anything the store held. */
function fits(rows: Rows, revision: string): boolean {
  const known = rows.map((row) => {
    const mark = marks.get(row) ?? sessionRowMark(row);
    marks.set(row, mark);
    return mark;
  });
  return revision.endsWith(`.${sessionListCheck(known)}`);
}

/**
 * The full list a reply leaves a reader with. An unchanged revision returns `held` itself, and a
 * row that did not change stays the same object. Undefined when the reader needs the full list.
 */
export function mergeNativeSessionList(
  held: NativeSessionListResult | undefined,
  reply: NativeSessionListReply,
): NativeSessionListResult | undefined {
  if (!reply.delta) return reply;
  const { delta, ...rest } = reply;
  if (!held?.revision || delta.from !== held.revision) return undefined;
  const sessions: Rows = [];
  let taken = 0;
  for (const step of delta.order) {
    const [source, start, count] =
      typeof step === 'number' ? [delta.rows, taken, step] : [held.sessions, ...step];
    if (![start, count].every((value) => Number.isSafeInteger(value) && value >= 0))
      return undefined;
    if (start + count > source.length) return undefined;
    for (let index = start; index < start + count; index++) sessions.push(source[index]);
    if (source === delta.rows) taken += count;
  }
  if (taken !== delta.rows.length || !fits(sessions, reply.revision)) return undefined;
  return reply.revision === held.revision ? held : { ...rest, sessions };
}

/** Asks for what changed since the held list, and for the whole list when that does not fit it. */
export async function readNativeSessionList(
  params: unknown,
  held: NativeSessionListResult | undefined,
  request: (params: NativeSessionListParams) => Promise<ResourceReadResult<NativeSessionListReply>>,
): Promise<ResourceReadResult<NativeSessionListResult>> {
  const target = params as NativeSessionListParams | undefined;
  const since = held?.revision && fits(held.sessions, held.revision) ? held.revision : null;
  const reply = await request({ ...target, since });
  const merged = mergeNativeSessionList(held, reply.data);
  if (merged) return { ...reply, data: merged };
  const whole = await request({ ...target, since: null });
  if (whole.data.delta) throw new Error('The gateway sent no complete session list');
  return { ...whole, data: whole.data };
}
