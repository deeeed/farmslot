import type { NativeSessionOutline } from '../rpc/native-session-outline.js';

import type { NativeTimelineEntry } from './native-history.js';
import { nativeOneLine, nativePromptSignal } from './native-session-bookmarks.js';

/** A stretch of a session with one title. */
export interface NativeChapter {
  startSequence: number;
  endSequence: number;
  title: string;
  /** Messages the operator sent in it. */
  turns: number;
  /** Who wrote the title: fixed rules, or the chapter model. */
  source: 'rules' | 'model';
}

export const NATIVE_CHAPTER_TITLE_CHARS = 48;
/** A pause this long starts a chapter even without a new message. */
const IDLE_GAP_MS = 10 * 60_000;
/** Chapters the rules leave of a long session. */
const RULE_CHAPTERS = 10;

/**
 * The steps of a session: one per message sent, plan proposed, or return after a pause of ten
 * minutes, titled with its first words. The chapter model reads these, so they are never merged
 * here; `nativeSessionChapters` is what a reader sees.
 */
export function nativeSessionSegments(entries: readonly NativeTimelineEntry[]): NativeChapter[] {
  const chapters: NativeChapter[] = [];
  let lastAt = Number.NaN;
  for (const entry of entries) {
    const at = Date.parse(entry.event.at);
    const current = chapters.at(-1);
    const isPrompt = entry.kind === 'user';
    const isProposal = entry.kind === 'plan' && entry.event.plan?.kind === 'proposal';
    if (!current || isPrompt || isProposal || at - lastAt > IDLE_GAP_MS) {
      const title = nativeOneLine(entry.text.replace(/^[#>*\s-]+/, ''), NATIVE_CHAPTER_TITLE_CHARS);
      chapters.push({
        startSequence: entry.key,
        endSequence: entry.key,
        title: title || 'Untitled',
        turns: isPrompt ? 1 : 0,
        source: 'rules',
      });
    } else {
      current.endSequence = entry.key;
    }
    if (Number.isFinite(at)) lastAt = at;
  }
  return chapters;
}

/** Events a step spans; keys are not always in order. */
const weight = ({ startSequence, endSequence }: NativeChapter) =>
  Math.max(1, endSequence - startSequence + 1);

/** How well a step's title names a chapter: a request of the operator, then others, then a ping. */
function titleRank({ title, turns }: NativeChapter): number {
  const signal = nativePromptSignal(title);
  if (signal === 'routine') return 2;
  return turns && signal === 'operator' ? 0 : 1;
}

/** One chapter over neighbouring steps, named after the first of the best-titled ones. */
function mergeSteps(steps: readonly NativeChapter[]): NativeChapter {
  return {
    startSequence: steps[0]!.startSequence,
    endSequence: Math.max(...steps.map(({ endSequence }) => endSequence)),
    title: steps.reduce((best, step) => (titleRank(step) < titleRank(best) ? step : best)).title,
    turns: steps.reduce((turns, step) => turns + step.turns, 0),
    source: 'rules',
  };
}

/** Merges the steps of a long session into ten chapters that span about as many events each. */
function balancedChapters(steps: readonly NativeChapter[]): NativeChapter[] {
  if (steps.length <= RULE_CHAPTERS) return [...steps];
  const chapters: NativeChapter[][] = [];
  let rest = steps.reduce((total, step) => total + weight(step), 0);
  let share = 0;
  let held = 0;
  steps.forEach((step, index) => {
    const open = RULE_CHAPTERS - chapters.length;
    const own = weight(step);
    // A step goes where most of it fits, as long as every chapter still to come gets one.
    const full = open > 0 && (held + own / 2 > share || steps.length - index <= open);
    if (full) {
      chapters.push([step]);
      share = rest / open;
      held = own;
    } else {
      chapters.at(-1)!.push(step);
      held += own;
    }
    rest -= own;
  });
  return chapters.map(mergeSteps);
}

/**
 * The outline to show: model chapters up to what the model read, then rule chapters, about ten at
 * most. A model chapter that starts before the loaded history still shows, since its sequences are enough to
 * jump once that history loads.
 */
export function nativeSessionChapters(
  entries: readonly NativeTimelineEntry[],
  outline: Pick<NativeSessionOutline, 'chapters' | 'coveredThrough'> | undefined,
): NativeChapter[] {
  const steps = nativeSessionSegments(entries);
  if (!outline?.chapters.length) return balancedChapters(steps);
  return [
    ...outline.chapters.map((chapter) => ({ ...chapter, source: 'model' as const })),
    ...balancedChapters(steps.filter((step) => step.startSequence > outline.coveredThrough)),
  ];
}
