import type {
  NativeSessionListParams,
  NativeSessionListReply,
  NativeSessionListResult,
} from '../rpc/native-session-list.js';

import type { ResourceReadResult } from './types.js';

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
  if (reply.revision === held.revision) return held;
  const sessions: NativeSessionListResult['sessions'] = [];
  let taken = 0;
  for (const step of delta.order) {
    const [source, start, count] =
      typeof step === 'number' ? [delta.rows, taken, step] : [held.sessions, ...step];
    if (start + count > source.length) return undefined;
    for (let index = start; index < start + count; index++) sessions.push(source[index]);
    if (source === delta.rows) taken += count;
  }
  return taken === delta.rows.length ? { ...rest, sessions } : undefined;
}

/** Asks for what changed since the held list, and for the whole list when that does not fit it. */
export async function readNativeSessionList(
  params: unknown,
  held: NativeSessionListResult | undefined,
  request: (params: NativeSessionListParams) => Promise<ResourceReadResult<NativeSessionListReply>>,
): Promise<ResourceReadResult<NativeSessionListResult>> {
  const target = params as NativeSessionListParams | undefined;
  const reply = await request({ ...target, since: held?.revision ?? null });
  const merged = mergeNativeSessionList(held, reply.data);
  if (merged) return { ...reply, data: merged };
  const whole = await request({ ...target, since: null });
  if (whole.data.delta) throw new Error('The gateway sent no complete session list');
  return { ...whole, data: whole.data };
}
