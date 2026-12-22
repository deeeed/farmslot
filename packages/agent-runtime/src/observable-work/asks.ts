import { fitsSnapshot, MAX_WORK_ASKS, type WorkAsk, type WorkSnapshot } from './schema.js';

// Observable Work Spec v1 §4.5: the unit's questions, kept after they close. It is a log beside
// the decision rules, so it never decides anything and never stands in the way of a write.

const instant = (at: number) => new Date(at).toISOString();

/** Log the question that revision `q` opened, or how it closed. */
export function withAsk(
  asks: WorkSnapshot['asks'],
  q: number,
  ask: WorkAsk,
  status: 'open' | 'resolved',
  at: number,
  chosen?: string,
): NonNullable<WorkSnapshot['asks']> {
  const id = `q${q}`;
  // A question an older writer opened has no entry yet; it gets one when it closes.
  const others = (asks ?? []).filter((entry) => entry.id !== id);
  return [
    ...others,
    {
      id,
      status,
      prompt: ask.text,
      options: ask.choices,
      ...(chosen === undefined ? {} : { chosen }),
      at: instant(at),
    },
  ].slice(-MAX_WORK_ASKS) as NonNullable<WorkSnapshot['asks']>;
}

/** Forget the oldest questions until the snapshot fits its size limit. */
export function fitAsks<T extends WorkSnapshot>(snapshot: T): T {
  let fitted = snapshot;
  while (fitted.asks && !fitsSnapshot(fitted)) {
    const { asks, ...rest } = fitted;
    const kept = asks.slice(1);
    fitted = (kept.length ? { ...rest, asks: kept } : rest) as T;
  }
  return fitted;
}
