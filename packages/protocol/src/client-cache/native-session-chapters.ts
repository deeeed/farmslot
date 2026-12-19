import type { NativeSessionOutline } from '../rpc/native-session-outline.js';

import type { NativeTimelineEntry } from './native-history.js';
import { nativeOneLine } from './native-session-bookmarks.js';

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

/**
 * Chapters found without a model: one per message sent, plan proposed, or return after a pause of
 * ten minutes, titled with its first words.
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

/**
 * The outline to show: model chapters up to what the model read, then rule chapters. A model
 * chapter that starts before the loaded history still shows, since its sequences are enough to
 * jump once that history loads.
 */
export function nativeSessionChapters(
  entries: readonly NativeTimelineEntry[],
  outline: Pick<NativeSessionOutline, 'chapters' | 'coveredThrough'> | undefined,
): NativeChapter[] {
  const segments = nativeSessionSegments(entries);
  if (!outline?.chapters.length) return segments;
  return [
    ...outline.chapters.map((chapter) => ({ ...chapter, source: 'model' as const })),
    ...segments.filter((segment) => segment.startSequence > outline.coveredThrough),
  ];
}
