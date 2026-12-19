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
  sessionDropCountLabel,
  type SessionWorkLinkItem,
  sessionWorkLinkItems,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';
import type { ResourceQueryController } from '../shared/resource-query-controller.js';

type PopoverModule = typeof import('./native-link-popover.js');
let popoverModule: Promise<PopoverModule> | undefined;
/** The popover, its parser and the update call load on first `+ Link`, never at cold start. */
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

@customElement('native-linked-work-bar')
export class NativeLinkedWorkBar extends LitElement {
  @property({ attribute: false }) session?: NativeSessionInfo;
  /** The update result, kept until the next session list read carries the same links. */
  @state() private savedLinks?: { key: string; links: NativeSessionWorkLinks };
  @state() private listed?: { key: string; links: NativeSessionWorkLinks };
  private listQuery?: ResourceQueryController<NativeSessionListResult>;
  /** The drop list, observed from the first open so linked drops show their real labels. */
  @state() private dropsQuery?: ResourceQueryController<DropListResult>;
  private dropsStarted = false;
  @state() private popoverMod?: PopoverModule;
  @state() private open = false;
  @state() private draft = '';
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
    .link-popover {
      position: absolute;
      top: 100%;
      left: 12px;
      z-index: 20;
      display: grid;
      gap: 6px;
      box-sizing: border-box;
      min-width: min(320px, calc(100% - 24px));
      max-width: calc(100% - 24px);
      padding: 8px;
    }
    .link-popover form,
    .link-popover li {
      display: flex;
      gap: 6px;
    }
    .link-popover ul {
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .link-popover .link-meta {
      color: ${unsafeCSS(colors.textMuted)};
    }
    .link-popover input,
    .link-popover li > :first-child {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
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
    if (
      this.listed?.key === this.key &&
      JSON.stringify(links) === JSON.stringify(this.listed.links)
    )
      return;
    // A newer list read supersedes the last update result for this session.
    this.listed = links ? { key: this.key, links } : undefined;
    this.savedLinks = undefined;
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    const previous = changed.get('session');
    if (changed.has('session') && previous?.id !== this.session?.id) {
      this.savedLinks = undefined;
      this.open = false;
      this.syncListed();
    }
    if (this.open && this.links?.dropIds.length) this.observeDrops();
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

  private async toggle(): Promise<void> {
    this.open = !this.open;
    this.error = '';
    if (this.open && !this.popoverMod) this.popoverMod = await loadLinkPopover();
  }

  private async update_(change: {
    add?: NativeSessionWorkLinksInput;
    remove?: NativeSessionWorkLinksRemoval;
  }): Promise<void> {
    const session = this.session;
    if (!session || !this.popoverMod || this.busy) return;
    const key = this.key;
    this.busy = true;
    this.error = '';
    try {
      const { gateway } = await import('../../gateway-client.js');
      const result = await this.popoverMod.updateSessionLinks(gateway, {
        sessionId: session.id,
        executionNodeId: session.executionNodeId,
        ...change,
      });
      this.savedLinks = { key, links: result.workLinks };
      if (change.add) this.draft = '';
    } catch (error) {
      // The gateway rejects bad or over-cap links with a message the operator can act on.
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = false;
    }
  }

  private add(): void {
    if (!this.popoverMod) return;
    const parsed = this.popoverMod.parseSessionWorkLinkInput(this.draft, {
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
            aria-expanded=${this.open ? 'true' : 'false'}
            title="Show linked drops"
            @click=${() => void this.toggle()}
          >
            ${sessionDropCountLabel(drops)}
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
        @click=${() => void this.toggle()}
      >
        + Link
      </button>
      ${this.open && this.popoverMod
        ? this.popoverMod.renderLinkPopover({
            links: this.links,
            drops: listedDrops,
            draft: this.draft,
            busy: this.busy,
            error: this.error,
            onDraft: (value) => {
              this.draft = value;
            },
            onAdd: () => this.add(),
            onRemove: (remove) => void this.update_({ remove }),
            onClose: () => {
              this.open = false;
            },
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
