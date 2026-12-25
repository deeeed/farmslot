import type {
  NativeSessionListParams,
  NativeSessionListReply,
  NativeSessionListResult,
} from '../rpc/native-session-list.js';

import type { ResourceReadResult } from './types.js';

/**
 * The lists this client got from the gateway since it started. Only these serve as a base: one read
 * back from the store can be anything the store held.
 */
const received = new WeakSet<NativeSessionListResult>();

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
  const sessions: NativeSessionListResult['sessions'] = [];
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
  if (taken !== delta.rows.length) return undefined;
  return reply.revision === held.revision ? held : { ...rest, sessions };
}

/** Asks for what changed since the held list, and for the whole list when that does not fit it. */
export async function readNativeSessionList(
  params: unknown,
  held: NativeSessionListResult | undefined,
  request: (params: NativeSessionListParams) => Promise<ResourceReadResult<NativeSessionListReply>>,
): Promise<ResourceReadResult<NativeSessionListResult>> {
  const target = params as NativeSessionListParams | undefined;
  const base = held && received.has(held) ? held : undefined;
  const accept = (reply: ResourceReadResult<unknown>, data: NativeSessionListResult) => {
    received.add(data);
    return { ...reply, data };
  };
  const reply = await request({ ...target, since: base?.revision ?? null });
  const merged = mergeNativeSessionList(base, reply.data);
  if (merged) return accept(reply, merged);
  const whole = await request({ ...target, since: null });
  if (whole.data.delta) throw new Error('The gateway sent no complete session list');
  return accept(whole, whole.data);
}
