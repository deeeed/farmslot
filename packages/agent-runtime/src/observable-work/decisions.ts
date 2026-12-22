import { withAsk } from './asks.js';
import { successor } from './edits.js';
import { invalid, refused } from './errors.js';
import { assertWorkSnapshot, type WorkSnapshot, type WorkState } from './schema.js';
import { detailFields, type WorkDetail } from './steps.js';

// Observable Work Spec v1 §4: one recorded outcome per question, decided under the owner's lock.

export const WORK_RESOLUTIONS = ['accept', 'reject', 'withdraw'] as const;
export type WorkResolution = (typeof WORK_RESOLUTIONS)[number];
export const isWorkResolution = (value: unknown): value is WorkResolution =>
  WORK_RESOLUTIONS.some((resolution) => resolution === value);

/** The revision a question is frozen at: a pending reply is the only write after it. */
export function questionRevision(snapshot: WorkSnapshot): number | undefined {
  if (!snapshot.ask) return undefined;
  return snapshot.ask.reply === undefined ? snapshot.seq : snapshot.seq - 1;
}

/** A responder's proposal. The caller has already matched `seq` to the question's revision. */
export function applyReply(current: WorkSnapshot, key: string, at: number): WorkSnapshot {
  const details = { currentSeq: current.seq };
  if (!current.ask) throw refused('no question is open', details);
  if (current.ask.reply !== undefined)
    throw refused('the question already has a reply; the first one wins', details);
  if (!Object.hasOwn(current.ask.choices, key))
    throw invalid(
      `${JSON.stringify(key)} is not a choice; choose ${Object.keys(current.ask.choices).join(' or ')}`,
      details,
    );
  return successor(current, { ...current, ask: { ...current.ask, reply: key } }, at);
}

/** The owner closes the question and names the next state in the same commit. */
export function applyResolve(
  current: WorkSnapshot,
  resolution: WorkResolution,
  state: WorkState,
  at: number,
  detail: WorkDetail = {},
): WorkSnapshot {
  const details = { currentSeq: current.seq };
  const q = questionRevision(current);
  if (!current.ask || q === undefined) throw refused('no question is open', details);
  const { ask, ...kept } = current;
  /** The unit without its question, which is logged with the detail in the same commit. */
  const closed = (last: NonNullable<WorkSnapshot['last']>): WorkSnapshot => {
    const next: unknown = {
      ...kept,
      ...detailFields(current, detail),
      state,
      last,
      asks: withAsk(kept.asks, q, ask, 'resolved', at, last.accepted),
    };
    assertWorkSnapshot(next);
    return successor(current, next, at);
  };
  if (resolution === 'withdraw') {
    if (ask.reply !== undefined)
      throw refused('a reply arrived first; accept or reject it', details);
    return closed({ q });
  }
  if (ask.reply === undefined)
    throw refused(`there is no reply to ${resolution}; withdraw the question instead`, details);
  if (resolution === 'accept' && state === 'cancelled')
    throw invalid('cancelling rejects the reply: use reject cancelled', details);
  return closed(resolution === 'accept' ? { q, accepted: ask.reply } : { q });
}
