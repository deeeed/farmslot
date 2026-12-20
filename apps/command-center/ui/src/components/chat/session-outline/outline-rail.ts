import { html, nothing } from 'lit';

import {
  type NativeChapter,
  type NativeHistoryWindowSummary,
  nativeRailMarks,
  nativeRailOffset,
  type NativeRailStop,
} from '@farmslot/protocol/client-cache';

export interface OutlineRailView {
  window: NativeHistoryWindowSummary;
  height: number;
  /** What the rail marks and a pointer snaps to. */
  stops: readonly NativeRailStop[];
  chapters: readonly NativeChapter[];
  showChapters: boolean;
  /** Turns that use the selected word. */
  matches: readonly number[];
  /** First row in view. */
  current?: number;
  /** Where the pointer is scrubbing. */
  scrub?: { top: number; label: string };
}

const at = (view: OutlineRailView, sequence: number) =>
  nativeRailOffset(sequence, {
    scopeStart: view.window.scopeStart,
    totalEvents: view.window.totalEvents,
    height: view.height,
  });

const band = (className: string, top: number, bottom: number, title?: string) =>
  html`<i
    class=${className}
    title=${title ?? nothing}
    style=${`top:${top}px;height:${Math.max(0, bottom - top)}px`}
  ></i>`;

export function renderRail(view: OutlineRailView) {
  const { earliestLoadedSequence, gap, windowed, scopeStart, totalEvents } = view.window;
  return html`${windowed && earliestLoadedSequence !== undefined
    ? band('unloaded', 0, at(view, earliestLoadedSequence))
    : nothing}
  ${gap ? band('unloaded', at(view, gap.after), at(view, gap.through)) : nothing}
  ${view.showChapters
    ? view.chapters.map((chapter, index) =>
        band(
          `chapter ${index % 2 ? 'odd' : ''}`,
          at(view, chapter.startSequence),
          at(view, chapter.endSequence),
        ),
      )
    : nativeRailMarks(view.stops, { scopeStart, totalEvents, height: view.height }).map(
        (mark) =>
          html`<i
            class="mark ${mark.stops.some(({ kind }) => kind === 'error')
              ? 'error'
              : mark.stops[0]!.kind}"
            style=${`top:${mark.top}px`}
          ></i>`,
      )}
  ${view.matches.map(
    (sequence) => html`<i class="match" style=${`top:${at(view, sequence)}px`}></i>`,
  )}
  ${view.current !== undefined
    ? html`<i class="current" style=${`top:${at(view, view.current)}px`}></i>`
    : nothing}
  ${view.scrub
    ? html`<span class="scrub-label" style=${`top:${view.scrub.top}px`}>${view.scrub.label}</span>`
    : nothing}`;
}
