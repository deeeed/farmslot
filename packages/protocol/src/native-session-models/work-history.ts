import type { NativeSessionInfo } from '../rpc/native-session.js';
import {
  type NativeSessionObservableWork,
  nativeSessionObservableWorkView,
} from '../rpc/native-session-observable-work.js';
import type {
  NativeSessionWorkDetail,
  NativeSessionWorkReadResult,
} from '../rpc/native-session-work-detail.js';

import { WORK_STATE_TONES, type WorkTone } from './work-tones.js';

// How loud a chat's header shows its unit, and the switcher between the units of one chat. Shared
// by Command Center and Companion.

const TERMINAL: ReadonlySet<NativeSessionObservableWork['state']> = new Set([
  'done',
  'failed',
  'cancelled',
]);

type TurnClock = Pick<NativeSessionInfo, 'state' | 'turnStartedAt' | 'lastTurnStartedAt'>;

/** A turn that began after the unit was last written is about something else. */
function turnAfter(updatedAt: number, session: TurnClock): boolean {
  const started = Date.parse(session.turnStartedAt ?? session.lastTurnStartedAt ?? '');
  // A host too old to say when turns start: a turn under way is taken for a new one.
  return Number.isNaN(started) ? session.state === 'running' : started > updatedAt;
}

/**
 * The compact chip that replaces the full bar once a finished unit is old news, or undefined while
 * the bar still says something: the unit is open, or it ended in the chat's latest turn.
 */
export function workHeaderChip(
  { state, updatedAt, unitCount = 0 }: NativeSessionObservableWork,
  session: TurnClock,
): { label: string; tone: WorkTone } | undefined {
  if (!TERMINAL.has(state) || !turnAfter(updatedAt, session)) return undefined;
  if (state === 'done')
    return { label: unitCount > 1 ? `Work · ${unitCount} done` : 'Work · Done', tone: 'muted' };
  return state === 'failed'
    ? { label: 'Work · Failed', tone: 'fail' }
    : { label: 'Work · Cancelled', tone: 'muted' };
}

export interface WorkHistoryItem {
  id: string;
  title: string;
  stateLabel: string;
  tone: WorkTone;
  /** `3/7`, or empty without a plan. */
  counts: string;
  /** The unit the chat's row shows. */
  current: boolean;
  selected: boolean;
}

/** The switcher's entries: the current unit, then the others newest first. Empty for just one. */
export function workHistoryItems(
  work: NativeSessionObservableWork,
  history: readonly NativeSessionObservableWork[] = [],
  selectedId = work.id,
): WorkHistoryItem[] {
  const past = history.filter(({ id }) => id !== work.id);
  if (!past.length) return [];
  return [work, ...past].map((unit) => {
    const { stateLabel, counts } = nativeSessionObservableWorkView(unit);
    return {
      id: unit.id,
      title: unit.title,
      stateLabel,
      tone: WORK_STATE_TONES[unit.state],
      counts,
      current: unit.id === work.id,
      selected: unit.id === selectedId,
    };
  });
}

/** A past unit picked in the switcher. The current one is never named, so it can move on. */
export interface WorkPick {
  id: string;
  /** When it was picked. Part of its reads: nothing follows a past unit's evidence in between. */
  at: number;
}

/** Undefined for the current unit. Picking again, even the same unit, is a new read. */
export const pickWork = (
  work: NativeSessionObservableWork,
  id: string,
  at = Date.now(),
): WorkPick | undefined => (id === work.id ? undefined : { id, at });

/** What an inspector holds of its last answers, so a read under way never blanks it. */
export interface HeldWork {
  detail?: NativeSessionWorkDetail | null;
  history?: readonly NativeSessionObservableWork[];
}

/** An answer without a unit still lists the others. */
export const holdWork = ({ work, history }: NativeSessionWorkReadResult): HeldWork => ({
  detail: work,
  ...(history ? { history } : {}),
});

/**
 * The unit to show: the past one that was picked, as its own read or else the list has it, or the
 * current one. A pick the node no longer has falls back to the current unit. Only its own read judges
 * its proof: the list can be older than the evidence.
 */
export function pickedWork(
  work: NativeSessionObservableWork,
  pickedId: string | undefined,
  { detail, history = [] }: HeldWork,
): NativeSessionObservableWork {
  if (!pickedId || pickedId === work.id) return work;
  if (detail?.summary.id === pickedId) return detail.summary;
  const listed = history.find(({ id }) => id === pickedId);
  if (!listed) return work;
  const { freshness: _older, ...unjudged } = listed;
  return { ...unjudged, verifiedPass: false };
}
