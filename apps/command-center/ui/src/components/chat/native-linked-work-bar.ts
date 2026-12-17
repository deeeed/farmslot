// ADR-079 section 4: compact linked-work bar under the active session header.
import { css, html, LitElement, nothing, type PropertyValues, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  Methods,
  type NativeSessionInfo,
  type NativeSessionListResult,
  type NativeSessionWorkLinks,
  type NativeSessionWorkLinksInput,
  type NativeSessionWorkLinksRemoval,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';
import type { ResourceQueryController } from '../shared/resource-query-controller.js';

type PopoverModule = typeof import('./native-link-popover.js');
let popoverModule: Promise<PopoverModule> | undefined;
/** The popover, its parser and the update call load on first `+ Link`, never at cold start. */
export const loadLinkPopover = () => (popoverModule ??= import('./native-link-popover.js'));

export interface LinkedWorkItem {
  kind: 'pr' | 'ticket' | 'run' | 'drop';
  id: string;
  label: string;
  href?: string;
  auto: boolean;
  remove: NativeSessionWorkLinksRemoval;
}

/** Chips for the bar and rows for the popover; removing an `auto` link dismisses it. */
export function linkedWorkItems(links: NativeSessionWorkLinks | undefined): LinkedWorkItem[] {
  if (!links) return [];
  const item = (kind: LinkedWorkItem['kind'], id: string, label: string, href?: string) => ({
    kind,
    id,
    label,
    ...(href ? { href } : {}),
    auto: false,
  });
  return [
    ...links.prs.map(({ host, repo, number, url, source }) => ({
      ...item('pr', `${host}/${repo}#${number}`, `${repo}#${number}`, url),
      auto: source === 'auto',
      remove: { prs: [{ host, repo, number }] },
    })),
    ...links.tickets.map(({ tracker, key, url, source }) => ({
      ...item('ticket', `${tracker}:${key}`, key, url),
      auto: source === 'auto',
      remove: { tickets: [{ tracker, key }] },
    })),
    ...links.runIds.map((id) => ({
      ...item('run', id, `run ${id.slice(0, 8)}`, `#run/${encodeURIComponent(id)}`),
      remove: { runIds: [id] },
    })),
    ...links.dropIds.map((id) => ({
      ...item('drop', id, `drop ${id.slice(0, 8)}`, `#drops?drop=${encodeURIComponent(id)}`),
      remove: { dropIds: [id] },
    })),
  ];
}

@customElement('native-linked-work-bar')
export class NativeLinkedWorkBar extends LitElement {
  @property({ attribute: false }) session?: NativeSessionInfo;
  /** The update result, kept until the next session list read carries the same links. */
  @state() private savedLinks?: { key: string; links: NativeSessionWorkLinks };
  @state() private listed?: { key: string; links: NativeSessionWorkLinks };
  private listQuery?: ResourceQueryController<NativeSessionListResult>;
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
      z-index: 20;
      display: grid;
      gap: 6px;
      min-width: 320px;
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
    const parsed = this.popoverMod.parseLinkInput(this.draft, this.links?.repo);
    if (!parsed.ok) {
      this.error = parsed.error;
      return;
    }
    void this.update_({ add: parsed.add });
  }

  override render() {
    if (!this.session) return nothing;
    const items = linkedWorkItems(this.links);
    return html`
      <span>Linked work</span>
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
