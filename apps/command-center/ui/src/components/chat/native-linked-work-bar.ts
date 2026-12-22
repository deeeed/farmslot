// ADR-079 section 4: compact linked-work bar under the active session header.
import { css, html, LitElement, nothing, type PropertyValues, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type DropListResult,
  Methods,
  type NativeSessionInfo,
  type NativeSessionListResult,
  type NativeSessionWorkLinks,
  type NativeSessionWorkLinksInput,
  type NativeSessionWorkLinksRemoval,
  readFullWorkLinks,
  sessionDropCountLabel,
  type SessionWorkLinkItem,
  sessionWorkLinkItems,
  truncatedWorkLinksKey,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';
import type { ResourceQueryController } from '../shared/resource-query-controller.js';

import type { LinkPopoverView } from './native-link-popover.js';

type PopoverModule = typeof import('./native-link-popover.js');
let popoverModule: Promise<PopoverModule> | undefined;
/** The popover, its parser and the update call load on its first open, never at cold start. */
export const loadLinkPopover = () => (popoverModule ??= import('./native-link-popover.js'));

export type LinkedWorkItem = SessionWorkLinkItem & { href?: string };

/** The shared link items with Command Center destinations: web for PRs and tickets, routes otherwise. */
export function linkedWorkItems(links: NativeSessionWorkLinks | undefined): LinkedWorkItem[] {
  return sessionWorkLinkItems(links).map((item) => {
    const href =
      item.url ??
      (item.kind === 'run'
        ? `#run/${encodeURIComponent(item.id)}`
        : item.kind === 'drop'
          ? `#drops?drop=${encodeURIComponent(item.id)}`
          : undefined);
    return href ? { ...item, href } : item;
  });
}

const NEW_VIEW: LinkPopoverView = {
  adding: false,
  editing: false,
  filter: 'all',
  query: '',
  draft: '',
};

@customElement('native-linked-work-bar')
export class NativeLinkedWorkBar extends LitElement {
  @property({ attribute: false }) session?: NativeSessionInfo;
  /** The update result, kept until the next session list read carries the same links. */
  @state() private savedLinks?: { key: string; links: NativeSessionWorkLinks };
  @state() private listed?: { key: string; links: NativeSessionWorkLinks };
  /** The preview row whose full links are being, or have been, read. */
  private fullLinksKey?: string;
  private listQuery?: ResourceQueryController<NativeSessionListResult>;
  /** The drop list, observed from the first open so linked drops show their real labels. */
  @state() private dropsQuery?: ResourceQueryController<DropListResult>;
  private dropsStarted = false;
  @state() private popoverMod?: PopoverModule;
  @state() private open = false;
  @state() private view = NEW_VIEW;
  /** The button that opened the popover, focused again when it closes. */
  private opener = 'native-link-toggle';
  @state() private busy = false;
  @state() private error = '';

  static styles = css`
    :host {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px;
      padding: 2px 12px;
      font-size: 11px;
      position: relative;
    }
    a,
    button,
    .link-popover {
      border: 1px solid #1e1e36;
      border-radius: 6px;
      color: ${unsafeCSS(colors.textSecondary)};
      background: ${unsafeCSS(colors.bgCard)};
      font: inherit;
      padding: 0 6px;
      text-decoration: none;
    }
    a[data-auto] {
      border-style: dashed;
    }
    button {
      cursor: pointer;
    }
    button[data-link-kind='drop']:hover {
      border-color: ${unsafeCSS(colors.accentHover)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    button[aria-pressed='true'] {
      border-color: ${unsafeCSS(colors.accentHover)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .link-popover {
      position: absolute;
      top: 100%;
      left: 12px;
      z-index: 20;
      display: flex;
      flex-direction: column;
      gap: 8px;
      box-sizing: border-box;
      width: min(440px, calc(100% - 24px));
      max-height: min(60vh, 480px);
      color-scheme: dark;
      padding: 8px;
    }
    .link-popover button {
      min-height: 24px;
    }
    .link-popover input {
      box-sizing: border-box;
      min-height: 28px;
      flex: none;
      padding: 0 8px;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 6px;
      color: ${unsafeCSS(colors.textPrimary)};
      background: ${unsafeCSS(colors.bgInput)};
      font: inherit;
    }
    .link-popover input::placeholder {
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .link-popover form {
      display: grid;
      gap: 6px;
      padding: 8px;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 6px;
    }
    .link-popover p {
      margin: 0;
    }
    .link-popover ul {
      margin: 0;
      padding: 0 8px 0 0;
      overflow-y: auto;
      list-style: none;
    }
    .link-expired {
      flex: none;
    }
    .link-expired .link-label {
      color: ${unsafeCSS(colors.textMuted)};
    }
    .link-expired summary {
      cursor: pointer;
    }
    .link-expired ul {
      max-height: 140px;
    }
    .link-row,
    .link-popover li {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .link-popover li {
      min-height: 28px;
    }
    .link-filters {
      flex-wrap: wrap;
    }
    .link-popover strong,
    .link-popover label {
      flex: 1;
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .link-row input,
    .link-label {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .link-meta {
      white-space: nowrap;
    }
    .link-error {
      color: ${unsafeCSS(colors.statusFail)};
    }
  `;

  private get key(): string {
    return this.session ? `${this.session.executionNodeId}/${this.session.id}` : '';
  }

  get links(): NativeSessionWorkLinks | undefined {
    if (this.savedLinks?.key === this.key) return this.savedLinks.links;
    return (
      this.session?.workLinks ?? (this.listed?.key === this.key ? this.listed.links : undefined)
    );
  }

  /**
   * The conversation history carries no links, so the bar observes the same cached
   * `native.session.list` read the chat view holds; the cache dedupes it into no extra request.
   */
  override connectedCallback(): void {
    super.connectedCallback();
    if (this.listQuery) return;
    void Promise.all([
      import('../shared/resource-query-controller.js'),
      import('../../resource-cache.js'),
      import('@farmslot/protocol/client-cache'),
    ]).then(([{ ResourceQueryController }, cache, { nativeObservationQuery }]) => {
      if (this.listQuery) return;
      const query = new ResourceQueryController<NativeSessionListResult>(this, () =>
        this.syncListed(),
      );
      this.listQuery = query;
      const owner = cache.getResourceNativeOwnerId();
      query.setQuery(
        owner
          ? nativeObservationQuery<NativeSessionListResult>(Methods.NATIVE_SESSION_LIST, {}, owner)
          : undefined,
      );
    });
  }

  private syncListed(): void {
    const query = this.listQuery;
    const entry = query?.belongsToWorkspace
      ? query.state.data?.sessions.find(
          (item) =>
            item.id === this.session?.id && item.executionNodeId === this.session.executionNodeId,
        )
      : undefined;
    const links = entry?.workLinks;
    if (entry?.workLinkTotals) {
      void this.loadFullLinks(entry);
      return;
    }
    this.fullLinksKey = undefined;
    if (
      this.listed?.key === this.key &&
      JSON.stringify(links) === JSON.stringify(this.listed.links)
    )
      return;
    // A newer list read supersedes the last update result for this session.
    this.listed = links ? { key: this.key, links } : undefined;
    this.savedLinks = undefined;
  }

  /** An ended session's row can hold only its newest links; the bar shows and edits all of them. */
  private async loadFullLinks(entry: NativeSessionListResult['sessions'][number]): Promise<void> {
    const { key } = this;
    const wanted = truncatedWorkLinksKey(entry);
    if (wanted === this.fullLinksKey) return;
    this.fullLinksKey = wanted;
    let links = entry.workLinks;
    try {
      const { gateway } = await import('../../gateway-client.js');
      links = await readFullWorkLinks(gateway, entry);
    } catch (error) {
      // The newest links still show; the next change of the row, or reopening, reads again.
      if (this.fullLinksKey !== wanted) return;
      this.error = error instanceof Error ? error.message : String(error);
    }
    if (key !== this.key || wanted !== this.fullLinksKey) return;
    this.listed = links ? { key, links } : undefined;
    this.savedLinks = undefined;
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    const previous = changed.get('session');
    if (changed.has('session') && previous?.id !== this.session?.id) {
      this.savedLinks = undefined;
      this.fullLinksKey = undefined;
      this.open = false;
      this.syncListed();
    }
    if (this.open && this.links?.dropIds.length) this.observeDrops();
    const { filter } = this.view;
    if (filter !== 'all' && !linkedWorkItems(this.links).some((item) => item.kind === filter))
      this.view = { ...this.view, filter: 'all' };
  }

  /** Starts on the first open with linked drops; the cache shares the read with the Drops view. */
  private observeDrops(): void {
    if (this.dropsStarted) return;
    this.dropsStarted = true;
    void Promise.all([
      import('../shared/resource-query-controller.js'),
      import('@farmslot/protocol/client-cache'),
    ]).then(
      ([{ ResourceQueryController }, { resourceQuery }]) => {
        const query = new ResourceQueryController<DropListResult>(this);
        query.setQuery(resourceQuery<DropListResult>(Methods.DROP_LIST, {}));
        this.dropsQuery = query;
      },
      (error: unknown) => {
        // A chunk that failed to load is retried on the next open; the failure still surfaces.
        this.dropsStarted = false;
        throw error;
      },
    );
  }

  /** `+ Link` opens the popover on its form, the drops chip on the drops; each closes it again. */
  private async toggle(adding: boolean): Promise<void> {
    if (this.open && (!adding || this.view.adding)) {
      this.open = false;
      return;
    }
    const opened: LinkPopoverView = { ...NEW_VIEW, filter: adding ? 'all' : 'drop' };
    this.view = { ...(this.open ? this.view : opened), adding };
    this.open = true;
    this.error = '';
    this.opener = adding ? 'native-link-toggle' : 'native-link-drops';
    this.popoverMod ??= await loadLinkPopover();
    if (this.view.adding) await this.focusOn('native-link-input');
  }

  private async close(): Promise<void> {
    this.open = false;
    // The drops chip is gone once its last drop is removed.
    await this.focusOn(this.links?.dropIds.length ? this.opener : 'native-link-toggle');
  }

  private async focusOn(testId: string): Promise<void> {
    await this.updateComplete;
    this.renderRoot.querySelector<HTMLElement>(`[data-testid="${testId}"]`)?.focus();
  }

  private async setView(change: Partial<LinkPopoverView>): Promise<void> {
    this.view = { ...this.view, ...change };
    if (change.adding === undefined) return;
    this.error = '';
    await this.focusOn(change.adding ? 'native-link-input' : 'native-link-add-toggle');
  }

  private async update_(change: {
    add?: NativeSessionWorkLinksInput;
    remove?: NativeSessionWorkLinksRemoval;
    /** Deleted for the whole farm once its link is gone. */
    deleteDropId?: string;
  }): Promise<void> {
    const session = this.session;
    if (!session || !this.popoverMod || this.busy) return;
    const key = this.key;
    const { draft } = this.view;
    const { deleteDropId, ...links } = change;
    let unlinked = '';
    this.busy = true;
    this.error = '';
    try {
      const { gateway } = await import('../../gateway-client.js');
      const result = await this.popoverMod.updateSessionLinks(gateway, {
        sessionId: session.id,
        executionNodeId: session.executionNodeId,
        ...links,
      });
      this.savedLinks = { key, links: result.workLinks };
      if (deleteDropId) {
        // Last, so a refused unlink deletes nothing and its row stays to try again.
        unlinked = 'The link is removed, but the drop was not deleted. Delete it in Drops: ';
        await this.popoverMod.deleteDrop(gateway, deleteDropId);
      }
      // A form reopened meanwhile starts empty and stays open.
      if (change.add && this.view.draft === draft) void this.setView({ adding: false, draft: '' });
    } catch (error) {
      // The gateway rejects bad or over-cap links with a message the operator can act on.
      if (key === this.key)
        this.error = `${unlinked}${error instanceof Error ? error.message : String(error)}`;
    } finally {
      this.busy = false;
    }
  }

  private add(): void {
    if (!this.popoverMod) return;
    const parsed = this.popoverMod.parseSessionWorkLinkInput(this.view.draft, {
      defaultRepo: this.links?.repo,
    });
    if (!parsed.ok) {
      this.error = parsed.error;
      return;
    }
    void this.update_({ add: parsed.add });
  }

  override render() {
    if (!this.session) return nothing;
    const items = linkedWorkItems(this.links).filter((item) => item.kind !== 'drop');
    const drops = this.links?.dropIds.length ?? 0;
    const listedDrops = this.dropsQuery?.belongsToWorkspace
      ? this.dropsQuery.state.data?.drops
      : undefined;
    return html`
      <span>Linked work</span>
      ${drops
        ? html`<button
            type="button"
            data-testid="native-link-drops"
            data-link-kind="drop"
            aria-haspopup="dialog"
            aria-expanded=${this.open ? 'true' : 'false'}
            title="Show linked drops, newest first"
            @click=${() => void this.toggle(false)}
          >
            ${sessionDropCountLabel(drops)} <span aria-hidden="true">${this.open ? '▴' : '▾'}</span>
          </button>`
        : nothing}
      ${items.map(
        (item) =>
          html`<a
            href=${item.href ?? nothing}
            target=${item.href?.startsWith('https:') ? '_blank' : nothing}
            rel=${item.href?.startsWith('https:') ? 'noopener noreferrer' : nothing}
            data-link-kind=${item.kind}
            ?data-auto=${item.auto}
            title=${item.auto ? `${item.label} (auto-attached)` : item.label}
            >${item.label}</a
          >`,
      )}
      <button
        type="button"
        data-testid="native-link-toggle"
        aria-expanded=${this.open ? 'true' : 'false'}
        @click=${() => void this.toggle(true)}
      >
        + Link
      </button>
      ${this.open && this.popoverMod
        ? this.popoverMod.renderLinkPopover({
            links: this.links,
            drops: listedDrops,
            view: this.view,
            busy: this.busy,
            error: this.error,
            onView: (change) => void this.setView(change),
            onAdd: () => this.add(),
            onRemove: (remove) => void this.update_({ remove }),
            onDeleteDrop: ({ id, remove }) => void this.update_({ remove, deleteDropId: id }),
            onClose: () => void this.close(),
          })
        : nothing}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-linked-work-bar': NativeLinkedWorkBar;
  }
}
