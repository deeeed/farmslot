// ADR-079 section 4: the lazily loaded linked-work popover behind the session linked-work bar.
import { html, nothing } from 'lit';
import { repeat } from 'lit/directives/repeat.js';

import {
  type DropItem,
  Methods,
  type NativeSessionLinksUpdateParams,
  type NativeSessionLinksUpdateResult,
  type NativeSessionWorkLinks,
  type NativeSessionWorkLinksRemoval,
  resolveSessionWorkLinkDrops,
  SESSION_WORK_LINK_HINT,
  SESSION_WORK_LINK_SEARCH_MIN,
  type SessionWorkLinkFilter,
  type SessionWorkLinkList,
  sessionWorkLinkList,
} from '@farmslot/protocol';

import { confirmDropDelete } from '../clipboard/drop-delete.js';

import { type LinkedWorkItem, linkedWorkItems } from './native-linked-work-bar.js';

export { deleteDrop } from '../clipboard/drop-delete.js';
/** Loaded with the popover so the parser stays out of the session view's first paint. */
export { parseSessionWorkLinkInput, SESSION_WORK_LINK_HINT } from '@farmslot/protocol';

export function updateSessionLinks(
  gateway: { request<T>(method: string, params?: unknown): Promise<T> },
  params: NativeSessionLinksUpdateParams,
): Promise<NativeSessionLinksUpdateResult> {
  return gateway.request<NativeSessionLinksUpdateResult>(
    Methods.NATIVE_SESSION_LINKS_UPDATE,
    params,
  );
}

/** What the open popover shows. It starts over on every open, so it is not URL state. */
export interface LinkPopoverView {
  adding: boolean;
  editing: boolean;
  filter: SessionWorkLinkFilter;
  query: string;
  draft: string;
}

export interface LinkPopoverContext {
  links: NativeSessionWorkLinks | undefined;
  /** Listed drops; linked drop ids resolve against them for label, kind and age. */
  drops?: readonly DropItem[];
  view: LinkPopoverView;
  busy: boolean;
  error: string;
  onView(change: Partial<LinkPopoverView>): void;
  onAdd(): void;
  onRemove(remove: NativeSessionWorkLinksRemoval): void;
  /** Removes this link, then deletes the listed drop for the whole farm. */
  onDeleteDrop(item: LinkedWorkItem): void;
  onClose(): void;
}

const inputValue = (event: Event) => (event.target as HTMLInputElement).value;

function renderAddForm({ view, busy, onView, onAdd }: LinkPopoverContext) {
  return html`<form
    data-testid="native-link-form"
    @submit=${(event: Event) => {
      event.preventDefault();
      onAdd();
    }}
  >
    <label for="native-link-input">Link work item</label>
    <div class="link-row">
      <input
        id="native-link-input"
        type="text"
        placeholder="PR, ticket, run or drop"
        aria-describedby="native-link-hint"
        data-testid="native-link-input"
        .value=${view.draft}
        ?disabled=${busy}
        @input=${(event: Event) => onView({ draft: inputValue(event) })}
      />
      <button type="submit" data-testid="native-link-add" ?disabled=${busy}>Link</button>
      <button
        type="button"
        data-testid="native-link-cancel"
        @click=${() => onView({ adding: false, draft: '' })}
      >
        Cancel
      </button>
    </div>
    <small id="native-link-hint">${SESSION_WORK_LINK_HINT}</small>
  </form>`;
}

function renderRow(item: LinkedWorkItem, ctx: LinkPopoverContext) {
  const { view, busy, onRemove, onDeleteDrop } = ctx;
  const web = item.href?.startsWith('https:');
  const action = item.auto ? 'Dismiss' : 'Remove';
  return html`<li data-link-kind=${item.kind} data-link-id=${item.id}>
    ${item.href
      ? html`<a
          class="link-label"
          href=${item.href}
          target=${web ? '_blank' : nothing}
          rel=${web ? 'noopener noreferrer' : nothing}
          title=${item.label}
          data-testid="native-link-open"
          >${item.label}</a
        >`
      : html`<span class="link-label">${item.label}</span>`}
    ${[item.badge, item.age, item.auto ? 'auto' : undefined].map((meta) =>
      meta ? html`<span class="link-meta">${meta}</span>` : nothing,
    )}
    ${view.editing
      ? html`<button
          type="button"
          data-testid="native-link-remove"
          aria-label=${`${action} ${item.label}`}
          title=${item.auto ? 'Dismiss: auto-attachment will not add it again' : 'Remove this link'}
          ?disabled=${busy}
          @click=${() => onRemove(item.remove)}
        >
          ${action}
        </button>`
      : nothing}
    ${view.editing && item.badge
      ? html`<button
          type="button"
          data-testid="native-link-delete-drop"
          aria-label=${`Delete drop ${item.label}`}
          title="Delete this drop and its files for everyone"
          ?disabled=${busy}
          @click=${() => {
            if (confirmDropDelete(item.label)) onDeleteDrop(item);
          }}
        >
          Delete
        </button>`
      : nothing}
  </li>`;
}

const renderRows = (rows: LinkedWorkItem[], ctx: LinkPopoverContext) =>
  html`<ul>
    ${repeat(
      rows,
      // Keyed, so a live reorder never points a focused Remove at another link.
      (item) => `${item.kind}:${item.id}`,
      (item) => renderRow(item, ctx),
    )}
  </ul>`;

type FoldedDrops = NonNullable<SessionWorkLinkList<LinkedWorkItem>['folded']>;

/** Drops with no title to show: closed until asked for, and nothing to open once expired. */
function renderFolded({ label, expired, rows }: FoldedDrops, ctx: LinkPopoverContext) {
  const dropIds = rows.map((item) => item.id);
  return html`<details class="link-expired" data-testid="native-link-expired">
    <summary>${label}</summary>
    ${ctx.view.editing && expired
      ? html`<button
          type="button"
          data-testid="native-link-remove-expired"
          ?disabled=${ctx.busy}
          @click=${() => ctx.onRemove({ dropIds })}
        >
          Remove all
        </button>`
      : nothing}
    ${renderRows(expired ? rows.map(({ href: _gone, ...item }) => item) : rows, ctx)}
  </details>`;
}

/** Filter chips and search stay above the scrolling rows. */
function renderList(items: LinkedWorkItem[], ctx: LinkPopoverContext) {
  const { drops, view, onView } = ctx;
  const { filters, filter, rows, folded } = sessionWorkLinkList(items, {
    drops,
    filter: view.filter,
    query: view.query,
  });
  return html`<div class="link-row link-filters" role="group" aria-label="Filter linked work">
      ${filters.map(
        (chip) =>
          html`<button
            type="button"
            data-testid="native-link-filter"
            data-link-filter=${chip.value}
            aria-pressed=${chip.value === filter ? 'true' : 'false'}
            @click=${() => onView({ filter: chip.value })}
          >
            ${chip.label} ${chip.count}
          </button>`,
      )}
    </div>
    ${items.length >= SESSION_WORK_LINK_SEARCH_MIN || view.query
      ? html`<input
          type="search"
          aria-label="Search linked work"
          placeholder="Search linked work"
          data-testid="native-link-search"
          .value=${view.query}
          @input=${(event: Event) => onView({ query: inputValue(event) })}
        />`
      : nothing}
    ${rows.length ? renderRows(rows, ctx) : folded ? nothing : html`<p>No linked work matches.</p>`}
    ${folded ? renderFolded(folded, ctx) : nothing}`;
}

export function renderLinkPopover(ctx: LinkPopoverContext) {
  const { view, onView } = ctx;
  const items = resolveSessionWorkLinkDrops(linkedWorkItems(ctx.links), ctx.drops);
  return html`<div
    class="link-popover"
    role="dialog"
    aria-label="Linked work"
    data-testid="native-link-popover"
    @keydown=${(event: KeyboardEvent) => {
      if (event.key === 'Escape') ctx.onClose();
    }}
  >
    <div class="link-row">
      <strong>Linked work (${items.length})</strong>
      ${items.length
        ? html`<button
            type="button"
            data-testid="native-link-edit"
            aria-label=${view.editing ? 'Done editing links' : 'Edit links'}
            @click=${() => onView({ editing: !view.editing })}
          >
            ${view.editing ? 'Done' : 'Edit'}
          </button>`
        : nothing}
      <button
        type="button"
        data-testid="native-link-add-toggle"
        aria-expanded=${view.adding ? 'true' : 'false'}
        @click=${() => onView({ adding: !view.adding, draft: '' })}
      >
        + Add
      </button>
      <button type="button" data-testid="native-link-close" @click=${() => ctx.onClose()}>
        Close
      </button>
    </div>
    ${view.adding ? renderAddForm(ctx) : nothing}
    ${ctx.error
      ? html`<div class="link-error" role="alert" data-testid="native-link-error">
          ${ctx.error}
        </div>`
      : nothing}
    ${items.length ? renderList(items, ctx) : html`<p>No linked work yet.</p>`}
  </div>`;
}
