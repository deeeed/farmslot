import { html, nothing } from 'lit';
import { live } from 'lit/directives/live.js';

import {
  NATIVE_BOOKMARK_KINDS,
  NATIVE_BOOKMARK_LABELS,
  type NativeBookmarkKind,
  type NativeSessionOutlineModel,
  type NativeTerm,
  nativeTermKey,
  type SessionOutlineTab,
} from '@farmslot/protocol/client-cache';
import type { ChapterModelChoice } from '@farmslot/review-dispatch';

import '../../shared/review-dispatch-picker.js';

/** Rows the list draws before the reader asks for the rest. */
const LIST_ROWS = 300;

export interface OutlinePanelView {
  /** False for a worker's chat, which the gateway writes no titles for. */
  titlesAvailable: boolean;
  model: NativeSessionOutlineModel;
  tab: Exclude<SessionOutlineTab, 'closed'>;
  hiddenKinds: readonly string[];
  term?: NativeTerm;
  /** Position within the selected word's turns. */
  match: number;
  current?: number;
  showAll: boolean;
  /** Older history is not loaded, so lists are incomplete. */
  partial: boolean;
  loading: boolean;
  chapterModel: ChapterModelChoice;
  settingsError: string;
  openTab(tab: SessionOutlineTab): void;
  toggleKind(kind: NativeBookmarkKind): void;
  jump(sequence: number): void;
  pickTerm(key: string): void;
  stepMatch(by: number): void;
  expand(): void;
  loadAll(): void;
  setEnabled(enabled: boolean): void;
  saveModel(event: Event): void;
  refreshTitles(): void;
}

const TABS = [
  ['bookmarks', 'Bookmarks'],
  ['words', 'Words'],
  ['chapters', 'Chapters'],
] as const;

/** The last item that starts at or before the reader's position; `starts` ascend. */
function currentIndex(starts: readonly number[], current: number | undefined): number {
  return current === undefined ? -1 : starts.filter((start) => start <= current).length - 1;
}

/** Switches between the landmarks and the full list; a short session has nothing more to show. */
function renderScope({ model, tab, openTab }: OutlinePanelView) {
  const { length: few } = model.curatedBookmarks;
  const { length: total } = model.bookmarks;
  if (few === total && tab !== 'all') return nothing;
  const scopes = [
    ['bookmarks', `Highlights (${few})`],
    ['all', `All (${total})`],
  ] as const;
  return html`<div class="scope" role="group" aria-label="Bookmarks shown">
    ${scopes.map(
      ([id, label]) =>
        html`<button
          aria-pressed=${tab === id ? 'true' : 'false'}
          data-testid=${`outline-scope-${id}`}
          @click=${() => openTab(id)}
        >
          ${label}
        </button>`,
    )}
  </div>`;
}

function renderKindChips(view: OutlinePanelView) {
  const counts = view.model.bookmarkCounts();
  return html`<div class="chips" role="group" aria-label="Bookmark kinds">
    ${NATIVE_BOOKMARK_KINDS.filter((kind) => counts.get(kind)).map(
      (kind) =>
        html`<button
          class="chip ${kind}"
          aria-pressed=${view.hiddenKinds.includes(kind) ? 'false' : 'true'}
          @click=${() => view.toggleKind(kind)}
        >
          ${NATIVE_BOOKMARK_LABELS[kind]} ${counts.get(kind)}
        </button>`,
    )}
  </div>`;
}

function renderBookmarks(view: OutlinePanelView) {
  const { model } = view;
  const all = view.tab === 'all';
  const bookmarks = all ? model.visibleBookmarks(view.hiddenKinds) : model.curatedBookmarks;
  const shown = view.showAll ? bookmarks : bookmarks.slice(-LIST_ROWS);
  const here = currentIndex(
    shown.map(({ sequence }) => sequence),
    view.current,
  );
  return html`${renderScope(view)}${all ? renderKindChips(view) : nothing}
  ${shown.length < bookmarks.length
    ? html`<button class="more" @click=${view.expand}>
        Show ${bookmarks.length - shown.length} earlier
      </button>`
    : nothing}
  ${shown.length
    ? html`<ol>
        ${shown.map(
          (bookmark, index) =>
            html`<li>
              <button
                class="entry ${bookmark.kind}"
                aria-current=${index === here ? 'location' : nothing}
                @click=${() => view.jump(bookmark.sequence)}
              >
                ${bookmark.label}
              </button>
            </li>`,
        )}
      </ol>`
    : html`<p>No bookmarks in the loaded history.</p>`}`;
}

/** The full list is a view of the bookmarks, not a tab of its own. */
const tabButton = (tab: SessionOutlineTab) => (tab === 'all' ? 'bookmarks' : tab);

function renderWords(view: OutlinePanelView) {
  const { term } = view;
  const { terms } = view.model;
  return html`${terms.length
    ? html`<div class="cloud" role="group" aria-label="Words of this session">
        ${terms.map((item) => {
          const key = nativeTermKey(item);
          const picked = term !== undefined && nativeTermKey(term) === key;
          return html`<button
            class="word s${item.size} ${item.kind}"
            aria-pressed=${picked ? 'true' : 'false'}
            title=${`${item.kind}, used ${item.count} times in ${item.matches.length} turns`}
            @click=${() => view.pickTerm(picked ? '' : key)}
          >
            ${item.text}
          </button>`;
        })}
      </div>`
    : html`<p>Reading the loaded history…</p>`}
  ${term
    ? html`<div class="matches" role="group" aria-label="Turns that use the word">
        <button aria-label="Previous turn" @click=${() => view.stepMatch(-1)}>↑</button>
        <span role="status"
          ><b>${term.text}</b> ${Math.min(view.match + 1, term.matches.length)} of
          ${term.matches.length}</span
        >
        <button aria-label="Next turn" @click=${() => view.stepMatch(1)}>↓</button>
      </div>`
    : nothing}`;
}

function renderTitleSettings(view: OutlinePanelView) {
  if (!view.titlesAvailable) return nothing;
  const { titles, titlesError, titlesUnsupported } = view.model;
  if (titlesUnsupported)
    return html`<p>Update the gateway to have a model title these chapters.</p>`;
  if (!titles)
    return titlesError ? html`<p role="alert">${titlesError}</p>` : html`<p>Reading settings…</p>`;
  const problem = view.settingsError || view.chapterModel.error || titlesError || titles.error;
  return html`<div class="titles">
    <label class="switch">
      <input
        type="checkbox"
        data-testid="outline-chapters-enabled"
        .checked=${live(titles.enabled)}
        @change=${(event: Event) =>
          view.setEnabled((event.currentTarget as HTMLInputElement).checked)}
      />
      Model-written titles
    </label>
    <p>
      ${titles.enabled ? 'Your messages' : 'When on, your messages'}, the start and end of answers,
      and tool and file names go to <code>${titles.model}</code>. Tool output never does.
    </p>
    ${titles.enabled
      ? html`<review-dispatch-picker
            model-only
            role="group"
            aria-label="Model for this session"
            data-testid="outline-chapters-model"
            .viewModel=${view.chapterModel.picker}
            .discover=${false}
            @review-dispatch-change=${view.saveModel}
          ></review-dispatch-picker>
          <div class="actions">
            <button
              data-testid="outline-chapters-refresh"
              ?disabled=${titles.running}
              @click=${view.refreshTitles}
            >
              ${titles.running ? 'Writing titles…' : 'Write titles now'}
            </button>
          </div>`
      : nothing}
    ${problem ? html`<p role="alert">${problem}</p>` : nothing}
  </div>`;
}

function renderChapters(view: OutlinePanelView) {
  const { chapters } = view.model;
  const here = currentIndex(
    chapters.map(({ startSequence }) => startSequence),
    view.current,
  );
  return html`${chapters.length
    ? html`<ol>
        ${chapters.map(
          (chapter, index) =>
            html`<li>
              <button
                class="entry chapter-entry"
                data-source=${chapter.source}
                aria-current=${index === here ? 'location' : nothing}
                @click=${() => view.jump(chapter.startSequence)}
              >
                ${chapter.title}
                ${chapter.turns > 1 ? html`<small>${chapter.turns} messages</small>` : nothing}
              </button>
            </li>`,
        )}
      </ol>`
    : html`<p>No chapters yet.</p>`}
  ${renderTitleSettings(view)}`;
}

export function renderOutlinePanel(view: OutlinePanelView) {
  return html`<section class="panel" aria-label="Session outline" data-testid="session-outline">
    <div class="tabs" role="group" aria-label="Outline">
      ${TABS.map(
        ([tab, label]) =>
          html`<button
            aria-pressed=${tabButton(view.tab) === tab ? 'true' : 'false'}
            data-testid=${`outline-tab-${tab}`}
            @click=${() => view.openTab(tab)}
          >
            ${label}
          </button>`,
      )}
      <button class="close" aria-label="Close outline" @click=${() => view.openTab('closed')}>
        ×
      </button>
    </div>
    <div class="body">
      ${tabButton(view.tab) === 'bookmarks'
        ? renderBookmarks(view)
        : view.tab === 'words'
          ? renderWords(view)
          : renderChapters(view)}
      ${view.partial
        ? html`<p>
            Only loaded history is listed.
            <button data-testid="outline-load-all" ?disabled=${view.loading} @click=${view.loadAll}>
              ${view.loading ? 'Loading…' : 'Load from the start'}
            </button>
          </p>`
        : nothing}
    </div>
  </section>`;
}
