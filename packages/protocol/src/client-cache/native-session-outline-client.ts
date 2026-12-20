import type { NativeSessionInfo } from '../rpc/native-session.js';
import type {
  NativeSessionOutlineChangedPayload,
  NativeSessionOutlineParams,
  NativeSessionOutlineResult,
  NativeSessionOutlineUpdateParams,
} from '../rpc/native-session-outline.js';
import { Methods } from '../rpc/registry.js';

import type { NativeTimelineEntry } from './native-history.js';
import {
  type NativeBookmark,
  type NativeBookmarkKind,
  nativeCuratedBookmarks,
  type NativeRailStop,
  nativeSessionBookmarks,
} from './native-session-bookmarks.js';
import { type NativeChapter, nativeSessionChapters } from './native-session-chapters.js';
import type { SessionOutlineTab } from './native-session-outline-fields.js';
import { type NativeTerm, NativeTermIndex } from './native-session-terms.js';

export interface NativeOutlineHost {
  request(
    method:
      | typeof Methods.NATIVE_SESSION_OUTLINE_GET
      | typeof Methods.NATIVE_SESSION_OUTLINE_UPDATE,
    params: NativeSessionOutlineParams | NativeSessionOutlineUpdateParams,
  ): Promise<NativeSessionOutlineResult>;
  /** Something a view shows changed. */
  changed(): void;
  /** Runs `work` when the client is idle; returns a cancel. */
  whenIdle(work: () => void): () => void;
}

/** Timelines up to this long are marked at once. */
const EAGER_ENTRIES = 1_000;
/** Settled messages past the last model chapter that make another refresh worth its cost. */
const REFRESH_TURNS = 6;

export const nativeTermKey = (term: Pick<NativeTerm, 'kind' | 'text'>) =>
  `${term.kind}:${term.text}`;

/** An unknown method means the gateway predates chapter titles, which is no fault to report. */
function isUnsupported(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (code === 'METHOD_NOT_FOUND' || code === 'UNKNOWN_METHOD') return true;
  return /unknown method|method not found/i.test(error instanceof Error ? error.message : '');
}

/**
 * What the outline of one selected session shows: bookmarks, words and chapters derived on this
 * client from the loaded timeline, and the gateway's model-written titles when the operator wants
 * them. Command Center and Companion share it and draw it their own way.
 */
export class NativeSessionOutlineModel {
  bookmarks: readonly NativeBookmark[] = [];
  /** The few bookmarks to show first. */
  curatedBookmarks: readonly NativeBookmark[] = [];
  terms: readonly NativeTerm[] = [];
  chapters: readonly NativeChapter[] = [];
  /** The gateway's answer; absent until read, offline, or on a gateway without this feature. */
  titles?: NativeSessionOutlineResult;
  titlesError = '';
  titlesUnsupported = false;

  /** The marks of the last filtered list: a pointer on the rail asks for them on every move. */
  private filteredStops?: { key: string; stops: readonly NativeRailStop[] };
  private entries?: readonly NativeTimelineEntry[];
  private index = new NativeTermIndex();
  private stopIndexing?: () => void;
  private stopMarking?: () => void;
  private wantTerms = false;
  private target?: NativeSessionOutlineParams;
  private sequence = 0;
  private autoRefreshed = '';

  constructor(private readonly host: NativeOutlineHost) {}

  /** The selected session; another one drops everything known about the last. */
  select(target: NativeSessionOutlineParams | undefined): void {
    if (
      this.target?.sessionId === target?.sessionId &&
      this.target?.executionNodeId === target?.executionNodeId
    )
      return;
    this.dispose();
    this.target = target;
    this.entries = undefined;
    this.index = new NativeTermIndex();
    this.bookmarks = [];
    this.curatedBookmarks = [];
    this.filteredStops = undefined;
    this.terms = [];
    this.chapters = [];
    this.titles = undefined;
    this.titlesError = '';
    this.titlesUnsupported = false;
    this.autoRefreshed = '';
  }

  /** The loaded timeline. Words are indexed in idle slices, and only once a view shows them. */
  update(entries: readonly NativeTimelineEntry[], wantTerms: boolean): void {
    const changed = entries !== this.entries;
    if (!changed && wantTerms === this.wantTerms) return;
    this.entries = entries;
    this.wantTerms = wantTerms;
    if (changed) {
      // A streamed answer changes a long timeline many times a second; the marks can wait a moment.
      if (this.bookmarks.length && entries.length > EAGER_ENTRIES) this.markLater();
      else this.mark();
    }
    if (wantTerms) this.indexTerms();
  }

  visibleBookmarks(hiddenKinds: readonly string[]): readonly NativeBookmark[] {
    if (!hiddenKinds.length) return this.bookmarks;
    const hidden = new Set(hiddenKinds);
    return this.bookmarks.filter((bookmark) => !hidden.has(bookmark.kind));
  }

  /** What the rail marks beside a tab: chapter starts, or the landmarks of the listed bookmarks. */
  railStops(tab: SessionOutlineTab, hiddenKinds: readonly string[]): readonly NativeRailStop[] {
    if (tab === 'chapters')
      return this.chapters.map(({ startSequence, title }) => ({
        sequence: startSequence,
        label: title,
      }));
    if (tab !== 'all' || !hiddenKinds.length) return this.curatedBookmarks;
    const key = hiddenKinds.join(',');
    if (this.filteredStops?.key !== key)
      this.filteredStops = {
        key,
        stops: nativeCuratedBookmarks(this.visibleBookmarks(hiddenKinds)),
      };
    return this.filteredStops.stops;
  }

  /** Whether the full list offers more than the landmarks: other bookmarks, or kinds to filter. */
  hasAllBookmarksView(): boolean {
    return this.curatedBookmarks.length < this.bookmarks.length || this.bookmarkCounts().size > 1;
  }

  bookmarkCounts(): ReadonlyMap<NativeBookmarkKind, number> {
    const counts = new Map<NativeBookmarkKind, number>();
    for (const { kind } of this.bookmarks) counts.set(kind, (counts.get(kind) ?? 0) + 1);
    return counts;
  }

  selectedTerm(key: string): NativeTerm | undefined {
    return key ? this.terms.find((term) => nativeTermKey(term) === key) : undefined;
  }

  async readTitles(): Promise<void> {
    await this.request(Methods.NATIVE_SESSION_OUTLINE_GET, {});
  }

  /** `native.session.outline.changed`. */
  receive(payload: NativeSessionOutlineChangedPayload | undefined): void {
    const { target } = this;
    if (
      target &&
      payload?.sessionId === target.sessionId &&
      payload.executionNodeId === (target.executionNodeId ?? 'local')
    )
      void this.readTitles();
  }

  async refreshTitles(): Promise<void> {
    await this.request(Methods.NATIVE_SESSION_OUTLINE_UPDATE, { refresh: true });
  }

  /** Model for this session alone; null returns to the operator's default. */
  async setModel(model: string | null): Promise<void> {
    await this.request(Methods.NATIVE_SESSION_OUTLINE_UPDATE, { model });
  }

  /** Asks for titles once enough turns settled, at most once for the same stretch of history. */
  refreshIfDue(state: NativeSessionInfo['state'] | undefined): void {
    const { titles } = this;
    if (!titles?.enabled || titles.running || titles.error || this.titlesError) return;
    if (state !== 'idle' && state !== 'closed') return;
    const covered = titles.outline?.coveredThrough ?? 0;
    const waiting = this.chapters.filter(
      (chapter) => chapter.source === 'rules' && chapter.startSequence > covered,
    );
    if (waiting.reduce((turns, chapter) => turns + chapter.turns, 0) < REFRESH_TURNS) return;
    const stretch = `${covered}:${waiting.at(-1)!.endSequence}`;
    if (stretch === this.autoRefreshed) return;
    this.autoRefreshed = stretch;
    void this.refreshTitles();
  }

  dispose(): void {
    this.sequence += 1;
    this.stopIndexing?.();
    this.stopIndexing = undefined;
    this.stopMarking?.();
    this.stopMarking = undefined;
  }

  private mark(): void {
    if (!this.entries) return;
    this.bookmarks = nativeSessionBookmarks(this.entries);
    this.curatedBookmarks = nativeCuratedBookmarks(this.bookmarks);
    this.filteredStops = undefined;
    this.chapters = nativeSessionChapters(this.entries, this.titles?.outline);
  }

  private markLater(): void {
    this.stopMarking ??= this.host.whenIdle(() => {
      this.stopMarking = undefined;
      this.mark();
      this.host.changed();
    });
  }

  private indexTerms(): void {
    if (this.stopIndexing || !this.entries) return;
    const step = () => {
      this.stopIndexing = undefined;
      if (!this.entries) return;
      if (this.index.sync(this.entries)) {
        this.terms = this.index.top();
        this.host.changed();
      } else this.stopIndexing = this.host.whenIdle(step);
    };
    this.stopIndexing = this.host.whenIdle(step);
  }

  private async request(
    method:
      | typeof Methods.NATIVE_SESSION_OUTLINE_GET
      | typeof Methods.NATIVE_SESSION_OUTLINE_UPDATE,
    change: Pick<NativeSessionOutlineUpdateParams, 'model' | 'refresh'>,
  ): Promise<void> {
    const { target } = this;
    if (!target) return;
    const sequence = ++this.sequence;
    let error = '';
    let titles = this.titles;
    let unsupported = false;
    try {
      titles = await this.host.request(method, { ...target, ...change });
    } catch (cause) {
      unsupported = isUnsupported(cause);
      if (!unsupported) error = cause instanceof Error ? cause.message : String(cause);
    }
    // A later call, or another session, already answered for this view.
    if (sequence !== this.sequence) return;
    this.titles = unsupported ? undefined : titles;
    this.titlesError = error;
    this.titlesUnsupported = unsupported;
    if (this.entries) this.chapters = nativeSessionChapters(this.entries, this.titles?.outline);
    this.host.changed();
  }
}
