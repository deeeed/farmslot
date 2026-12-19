import { html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  Events,
  type NativeSessionInfo,
  type NativeSessionOutlineChangedPayload,
  type NativeSessionOutlineResult,
} from '@farmslot/protocol';
import {
  type NativeBookmark,
  type NativeBookmarkKind,
  type NativeHistoryWindowSummary,
  nativeRailTarget,
  NativeSessionOutlineModel,
  type NativeTimelineEntry,
  type SessionOutlineTab,
} from '@farmslot/protocol/client-cache';
import { ChapterModelChoice } from '@farmslot/review-dispatch';

import { gateway } from '../../../gateway-client.js';
import {
  readOperatorPrefs,
  saveOperatorPrefs,
  subscribeOperatorPrefs,
} from '../../../utils/operator-prefs.js';
import type { NativeSessionApi } from '../native-workspace/native-session-api.js';

import { renderOutlinePanel } from './outline-panel.js';
import { type OutlineRailView, renderRail } from './outline-rail.js';
import { outlineStyles } from './outline-styles.js';

/** The choices the view that holds the outline keeps, in its URL where it has one. */
export interface SessionOutlineChoices {
  tab: SessionOutlineTab;
  hiddenKinds: readonly string[];
  term: string;
}

/** Below this much room the panel lies over the conversation instead of beside it. */
const SIDE_BY_SIDE_PX = 720;

/**
 * The rail beside a conversation and the panel it opens. It derives everything from the loaded
 * timeline, so it works offline; only chapter titles may come from the gateway.
 */
@customElement('native-session-outline')
export class NativeSessionOutline extends LitElement {
  static override styles = outlineStyles;

  @property({ attribute: false }) api!: NativeSessionApi;
  @property({ attribute: false }) session?: NativeSessionInfo;
  /** Worker views show another principal's lease window, which has no outline of its own. */
  @property({ type: Boolean }) titlesAvailable = true;
  @property({ attribute: false }) entries: readonly NativeTimelineEntry[] = [];
  @property({ attribute: false }) historyWindow?: NativeHistoryWindowSummary | null;
  @property({ attribute: false }) choices: SessionOutlineChoices = {
    tab: 'closed',
    hiddenKinds: [],
    term: '',
  };
  @property({ attribute: false }) onChoose: (choices: Partial<SessionOutlineChoices>) => void =
    () => {};
  /** Show the row of a journal sequence, loading it first when it is not here yet. */
  @property({ attribute: false }) onJump: (sequence: number) => void = () => {};
  @property({ attribute: false }) onLoadAll: () => void = () => {};
  @property({ attribute: false }) timeline: () => HTMLElement | null = () => null;
  @property({ type: Boolean, reflect: true }) overlay = false;

  @state() private railHeight = 0;
  @state() private current?: number;
  @state() private scrub?: { top: number; label: string };
  @state() private match = 0;
  @state() private showAll = false;
  @state() private settingsError = '';

  readonly model = new NativeSessionOutlineModel({
    request: (method, params) => this.api.request<NativeSessionOutlineResult>(method, params),
    changed: () => this.requestUpdate(),
    whenIdle: (work) => {
      if (typeof requestIdleCallback === 'function') {
        const handle = requestIdleCallback(work, { timeout: 500 });
        return () => cancelIdleCallback(handle);
      }
      const handle = setTimeout(work, 16);
      return () => clearTimeout(handle);
    },
  });
  private chapterModel = new ChapterModelChoice();
  private stopEvents: (() => void)[] = [];
  private resized?: ResizeObserver;
  private scroller?: HTMLElement;
  private titlesFor = '';
  private titlePrefs = '';

  override connectedCallback(): void {
    super.connectedCallback();
    this.titlePrefs = chapterPrefs();
    this.stopEvents = [
      gateway.subscribe<NativeSessionOutlineChangedPayload>(
        Events.NATIVE_SESSION_OUTLINE_CHANGED,
        (payload) => this.model.receive(payload),
      ),
      // Both can change what the gateway answers, and its own event is missed while offline.
      gateway.onConnectionChange(this.rereadTitles),
      subscribeOperatorPrefs(this.prefsChanged),
    ];
    this.resized = new ResizeObserver(() => this.measure());
    if (this.parentElement) this.resized.observe(this.parentElement);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    for (const stop of this.stopEvents.splice(0)) stop();
    this.resized?.disconnect();
    this.scroller?.removeEventListener('scroll', this.scrolled);
    this.scroller = undefined;
    this.model.dispose();
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    const { session } = this;
    this.model.select(
      session && { sessionId: session.id, executionNodeId: session.executionNodeId },
    );
    if (changed.has('session') && changed.get('session')?.id !== session?.id)
      this.chapterModel = new ChapterModelChoice();
    const { titles } = this.model;
    const own = titles?.modelSource === 'session';
    if (titles) this.chapterModel.show(own ? titles.model : null, own ? null : titles.model);
    this.model.update(this.entries, this.choices.tab === 'words' || Boolean(this.choices.term));
    if (changed.has('choices') && changed.get('choices')?.term !== this.choices.term)
      this.match = 0;
  }

  protected override updated(): void {
    const scroller = this.timeline();
    if (scroller && scroller !== this.scroller) {
      this.scroller?.removeEventListener('scroll', this.scrolled);
      this.scroller = scroller;
      scroller.addEventListener('scroll', this.scrolled, { passive: true });
      this.measure();
    }
    this.syncTitles();
  }

  private readonly rereadTitles = (): void => {
    this.titlesFor = '';
    this.requestUpdate();
  };

  /** Every gateway notice lands here; only a change to the chapter choices is worth a read. */
  private readonly prefsChanged = (): void => {
    const prefs = chapterPrefs();
    if (prefs === this.titlePrefs) return;
    this.titlePrefs = prefs;
    this.rereadTitles();
  };

  /** Titles are read when the chapters are opened; the gateway's event and these hooks read again. */
  private syncTitles(): void {
    const { session } = this;
    if (!session || !this.titlesAvailable || this.choices.tab !== 'chapters') {
      this.titlesFor = '';
      return;
    }
    const key = `${session.executionNodeId}:${session.id}`;
    if (this.titlesFor !== key) {
      this.titlesFor = key;
      void this.model.readTitles();
    } else this.model.refreshIfDue(session.state);
  }

  private measure(): void {
    this.overlay = (this.parentElement?.clientWidth ?? 0) < SIDE_BY_SIDE_PX;
    this.railHeight = this.renderRoot.querySelector('.rail')?.clientHeight ?? 0;
    this.scrolled();
  }

  private readonly scrolled = (): void => {
    const { scroller } = this;
    if (!scroller) return;
    const edge = scroller.getBoundingClientRect().top;
    for (const row of scroller.querySelectorAll<HTMLElement>('[data-sequence]')) {
      const box = row.getBoundingClientRect();
      if (!box.height || box.bottom <= edge + 1) continue;
      this.current = Number(row.dataset.sequence);
      return;
    }
  };

  private railView(window: NativeHistoryWindowSummary): OutlineRailView {
    const { model, choices } = this;
    return {
      window,
      height: this.railHeight,
      bookmarks: model.visibleBookmarks(choices.hiddenKinds),
      chapters: model.chapters,
      showChapters: choices.tab === 'chapters',
      matches: model.selectedTerm(choices.term)?.matches ?? [],
      current: this.current,
      scrub: this.scrub,
    };
  }

  private scrubAt(event: PointerEvent, window: NativeHistoryWindowSummary) {
    const rail = event.currentTarget as HTMLElement;
    const view = this.railView(window);
    const top = Math.min(
      view.height,
      Math.max(0, event.clientY - rail.getBoundingClientRect().top),
    );
    const target = nativeRailTarget(
      top,
      { ...window, height: view.height },
      view.bookmarks,
      window,
    );
    const label = target.missing
      ? 'Not loaded yet. Click to load'
      : (target.label ?? chapterTitle(view, target.sequence) ?? `Event ${target.sequence}`);
    return { sequence: target.sequence, top, label };
  }

  private keyed(event: KeyboardEvent, bookmarks: readonly NativeBookmark[]): void {
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const at = this.current ?? 0;
    const next =
      event.key === 'Home'
        ? bookmarks[0]
        : event.key === 'End'
          ? bookmarks.at(-1)
          : event.key === 'ArrowUp'
            ? bookmarks.filter(({ sequence }) => sequence < at).at(-1)
            : bookmarks.find(({ sequence }) => sequence > at);
    if (!next) return;
    this.current = next.sequence;
    this.onJump(next.sequence);
  }

  private renderRailColumn(window: NativeHistoryWindowSummary) {
    const view = this.railView(window);
    const label = view.bookmarks
      .filter(({ sequence }) => sequence <= (this.current ?? 0))
      .at(-1)?.label;
    const open = this.choices.tab !== 'closed';
    return html`<div class="column">
      <button
        class="open"
        data-testid="outline-toggle"
        aria-expanded=${open ? 'true' : 'false'}
        aria-label=${open ? 'Close session outline' : 'Open session outline'}
        title="Session outline"
        @click=${() => this.onChoose({ tab: open ? 'closed' : 'bookmarks' })}
      >
        ☰
      </button>
      <div
        class="rail"
        data-testid="outline-rail"
        role="slider"
        tabindex="0"
        aria-label="Position in the session"
        aria-orientation="vertical"
        aria-valuemin=${window.scopeStart}
        aria-valuemax=${window.totalEvents}
        aria-valuenow=${this.current ?? window.totalEvents}
        aria-valuetext=${label ?? nothing}
        @keydown=${(event: KeyboardEvent) => this.keyed(event, view.bookmarks)}
        @pointermove=${(event: PointerEvent) => {
          this.scrub = this.scrubAt(event, window);
        }}
        @pointerdown=${(event: PointerEvent) => {
          (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
          this.scrub = this.scrubAt(event, window);
        }}
        @pointerup=${(event: PointerEvent) => {
          const { sequence } = this.scrubAt(event, window);
          if (event.pointerType !== 'mouse') this.scrub = undefined;
          this.onJump(sequence);
        }}
        @pointerleave=${() => {
          this.scrub = undefined;
        }}
        @pointercancel=${() => {
          this.scrub = undefined;
        }}
      >
        ${renderRail(view)}
      </div>
    </div>`;
  }

  private async setEnabled(enabled: boolean): Promise<void> {
    this.settingsError = '';
    try {
      await saveOperatorPrefs({ 'chat.chapters.enabled': enabled });
    } catch (error) {
      this.settingsError = error instanceof Error ? error.message : String(error);
    }
    await this.model.readTitles();
  }

  private renderPanel(tab: Exclude<SessionOutlineTab, 'closed'>) {
    const { model, choices, historyWindow } = this;
    const term = model.selectedTerm(choices.term);
    return renderOutlinePanel({
      model,
      tab,
      hiddenKinds: choices.hiddenKinds,
      term,
      match: this.match,
      current: this.current,
      showAll: this.showAll,
      titlesAvailable: this.titlesAvailable,
      partial: Boolean(historyWindow?.windowed),
      loading: Boolean(historyWindow?.loadingEarlier),
      chapterModel: this.chapterModel,
      settingsError: this.settingsError,
      openTab: (next) => this.onChoose({ tab: next }),
      toggleKind: (kind: NativeBookmarkKind) =>
        this.onChoose({
          hiddenKinds: choices.hiddenKinds.includes(kind)
            ? choices.hiddenKinds.filter((hidden) => hidden !== kind)
            : [...choices.hiddenKinds, kind],
        }),
      jump: (sequence) => {
        this.onJump(sequence);
        // The panel covers the conversation it points into.
        if (this.overlay) this.onChoose({ tab: 'closed' });
      },
      pickTerm: (key) => {
        this.onChoose({ term: key });
        const first = model.selectedTerm(key)?.matches[0];
        if (first !== undefined) this.onJump(first);
      },
      stepMatch: (by) => {
        if (!term) return;
        this.match = (this.match + by + term.matches.length) % term.matches.length;
        this.onJump(term.matches[this.match]!);
      },
      expand: () => {
        this.showAll = true;
      },
      loadAll: () => this.onLoadAll(),
      setEnabled: (enabled) => void this.setEnabled(enabled),
      saveModel: (event) => {
        event.stopPropagation();
        if (!this.chapterModel.error) void this.model.setModel(this.chapterModel.model);
        this.requestUpdate();
      },
      refreshTitles: () => void this.model.refreshTitles(),
    });
  }

  protected override render() {
    const { historyWindow, choices } = this;
    if (!historyWindow || !historyWindow.totalEvents) return nothing;
    return html`${this.renderRailColumn(historyWindow)}${choices.tab === 'closed'
      ? nothing
      : this.renderPanel(choices.tab)}`;
  }
}

function chapterPrefs(): string {
  const prefs = readOperatorPrefs();
  return `${prefs['chat.chapters.enabled']}:${prefs['chat.chapters.model']}`;
}

/** The chapter a sequence falls in. */
function chapterTitle(view: OutlineRailView, sequence: number): string | undefined {
  return view.chapters.filter(({ startSequence }) => startSequence <= sequence).at(-1)?.title;
}

declare global {
  interface HTMLElementTagNameMap {
    'native-session-outline': NativeSessionOutline;
  }
}
