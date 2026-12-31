import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import { gateway } from '../../gateway-client.js';
import {
  type GatewayProfile,
  type GatewayProfileList,
  gatewayProfiles,
  type GatewayProfileStore,
} from '../../gateway-profiles.js';
import { colors, fonts } from '../../styles/theme-tokens.js';
import { reloadWindow } from '../../utils/app-shell-routing.js';
import { navigateHash } from '../../utils/url-state.js';

type Editing = { kind: 'add' } | { kind: 'rename' | 'remove'; id: string };

/** Tells the top bar that a name or the list changed. */
export const GATEWAYS_CHANGED = 'gateways-changed';

/**
 * The saved gateways of this browser or Desktop app. One gateway shows only "+ Add gateway";
 * from two on, each is a button that switches to it, and Manage gateways edits the list.
 */
@customElement('gateway-switcher')
export class GatewaySwitcher extends LitElement {
  @state() private saved: GatewayProfileList = { activeProfileId: null, profiles: [] };
  @state() private editing: Editing | null = null;
  @state() private managing = false;
  @state() private busy = false;
  @state() private error = '';
  private readonly store: GatewayProfileStore | undefined = gatewayProfiles();

  static styles = css`
    :host {
      display: block;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    ul {
      margin: 0 0 6px;
      padding: 0;
      list-style: none;
    }
    li {
      display: flex;
      align-items: center;
      gap: 4px;
    }
    form {
      display: grid;
      gap: 6px;
      margin: 4px 0;
    }
    button,
    input {
      min-height: 28px;
      padding: 4px 8px;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 6px;
      background: ${unsafeCSS(colors.bgCard)};
      color: inherit;
      font: inherit;
    }
    button {
      cursor: pointer;
    }
    button:disabled {
      cursor: default;
    }
    button:hover:enabled {
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    button:focus-visible,
    input:focus-visible {
      outline: 1.5px solid ${unsafeCSS(colors.accent)};
      outline-offset: 1px;
    }
    .switch {
      display: grid;
      flex: 1;
      min-width: 0;
      border-color: transparent;
      background: transparent;
      text-align: left;
    }
    .switch:hover:enabled {
      background: ${unsafeCSS(colors.bgCard)};
    }
    .switch[aria-current='true'] {
      border-color: ${unsafeCSS(colors.accent)};
    }
    .switch span {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .url {
      color: ${unsafeCSS(colors.textMuted)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
    }
    .actions {
      display: flex;
      gap: 6px;
    }
    .error {
      color: ${unsafeCSS(colors.statusFail)};
      overflow-wrap: anywhere;
    }
    @media (max-width: 720px) {
      button,
      input {
        min-height: 40px;
      }
    }
  `;

  connectedCallback(): void {
    super.connectedCallback();
    this.refresh();
    window.addEventListener('focus', this.refresh);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener('focus', this.refresh);
  }

  /** Reads the list again, unless a form is open: that would close it. */
  private readonly refresh = (): void => {
    if (!this.editing) void this.run(async () => undefined);
  };

  /** One change, then the list as stored. A failure is shown and leaves the form open. */
  private async run(change: (store: GatewayProfileStore) => Promise<void>): Promise<void> {
    if (!this.store || this.busy) return;
    this.busy = true;
    this.error = '';
    try {
      await change(this.store);
      this.saved = await this.store.list();
      this.editing = null;
      this.dispatchEvent(new CustomEvent(GATEWAYS_CHANGED));
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = false;
    }
  }

  private switchTo(profile: GatewayProfile): void {
    void this.run(async (store) => {
      // Asked now: the other window may have closed since the list was drawn.
      const { openProfileIds } = await store.list();
      if (store.openWindow && openProfileIds?.includes(profile.id))
        return store.openWindow(profile.id);
      await store.activate(profile.id);
      // A new document is the isolation: no socket, subscription, cache or credential of the
      // gateway being left survives it. Its addresses name things the other gateway lacks.
      gateway.disconnect();
      navigateHash('#home', 'replace', null, { inheritGlobalFilters: false });
      reloadWindow();
    });
  }

  private isOpenElsewhere(profile: GatewayProfile): boolean {
    return Boolean(this.store?.openWindow && this.saved.openProfileIds?.includes(profile.id));
  }

  private openWindow(profile: GatewayProfile): void {
    void this.run(async (store) => store.openWindow?.(profile.id));
  }

  private submit(event: SubmitEvent): void {
    event.preventDefault();
    if (!(event.currentTarget instanceof HTMLFormElement)) return;
    const data = new FormData(event.currentTarget);
    const name = String(data.get('name') ?? '');
    const editing = this.editing;
    if (editing?.kind === 'rename') void this.run((store) => store.rename(editing.id, name));
    else void this.run((store) => store.add(name, String(data.get('url') ?? '')));
  }

  private edit(editing: Editing | null): void {
    this.error = '';
    this.editing = editing;
    if (editing && editing.kind !== 'remove')
      void this.updateComplete.then(() =>
        this.renderRoot.querySelector<HTMLInputElement>('input')?.focus(),
      );
  }

  private renderForm(profile?: GatewayProfile) {
    return html`<form
      data-testid=${profile ? 'gateway-rename-form' : 'gateway-add-form'}
      @submit=${(event: SubmitEvent) => this.submit(event)}
    >
      <input
        name="name"
        data-testid="gateway-name-input"
        required
        maxlength="80"
        autocomplete="off"
        placeholder="Name"
        aria-label="Gateway name"
        .value=${profile?.name ?? ''}
      />
      ${profile
        ? nothing
        : html`<input
            name="url"
            data-testid="gateway-url-input"
            required
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
            inputmode="url"
            placeholder="wss://host/ws"
            aria-label="Gateway URL"
          />`}
      <span class="actions">
        <button type="submit" data-testid="gateway-save" ?disabled=${this.busy}>Save</button>
        <button type="button" @click=${() => this.edit(null)}>Cancel</button>
      </span>
    </form>`;
  }

  private renderRemoval(profile: GatewayProfile) {
    return html`<span class="switch">Remove ${profile.name} and its saved sign-in?</span>
      <button
        type="button"
        data-testid="gateway-remove-confirm"
        ?disabled=${this.busy}
        @click=${() => void this.run((store) => store.remove(profile.id))}
      >
        Remove
      </button>
      <button type="button" @click=${() => this.edit(null)}>Cancel</button>`;
  }

  private renderProfile(profile: GatewayProfile) {
    const editing = this.editing;
    if (editing && editing.kind !== 'add' && editing.id === profile.id)
      return html`<li>
        ${editing.kind === 'rename' ? this.renderForm(profile) : this.renderRemoval(profile)}
      </li>`;
    const active = profile.id === this.saved.activeProfileId;
    const elsewhere = this.isOpenElsewhere(profile);
    return html`<li data-testid="gateway-profile" data-gateway-url=${profile.url}>
      <button
        type="button"
        class="switch"
        data-testid="gateway-switch"
        aria-current=${active ? 'true' : 'false'}
        ?disabled=${active || this.busy}
        title=${active
          ? `This window is on ${profile.url}`
          : elsewhere
            ? `Show the window on ${profile.url}`
            : `Switch to ${profile.url}`}
        @click=${() => this.switchTo(profile)}
      >
        <span>${profile.name}</span
        ><span class="url">${elsewhere ? 'Open in another window' : profile.url}</span>
      </button>
      ${this.managing ? this.renderManagement(profile, active) : nothing}
      ${this.store?.openWindow && !this.managing && !active && !elsewhere
        ? html`<button
            type="button"
            data-testid="gateway-open-window"
            aria-label=${`Open ${profile.name} in New Window`}
            ?disabled=${this.busy}
            @click=${() => this.openWindow(profile)}
          >
            Open in New Window
          </button>`
        : nothing}
    </li>`;
  }

  private renderManagement(profile: GatewayProfile, active: boolean) {
    return html`<button
        type="button"
        data-testid="gateway-rename"
        aria-label=${`Rename ${profile.name}`}
        title="Rename"
        @click=${() => this.edit({ kind: 'rename', id: profile.id })}
      >
        ✎
      </button>
      ${active
        ? nothing
        : html`<button
            type="button"
            aria-label=${`Remove ${profile.name}`}
            title="Remove"
            @click=${() => this.edit({ kind: 'remove', id: profile.id })}
          >
            ×
          </button>`} `;
  }

  private renderAdd() {
    if (this.editing?.kind === 'add') return this.renderForm();
    return html`<button
      type="button"
      data-testid="gateway-add"
      @click=${() => this.edit({ kind: 'add' })}
    >
      + Add gateway
    </button>`;
  }

  private toggleManaging(): void {
    this.managing = !this.managing;
    this.edit(null);
  }

  render() {
    if (!this.store) return nothing;
    const { profiles, activeProfileId } = this.saved;
    const others = profiles.some(({ id }) => id !== activeProfileId);
    return html`
      ${others
        ? html`<ul aria-label="Saved gateways">
            ${profiles.map((profile) => this.renderProfile(profile))}
          </ul>`
        : nothing}
      ${!others || this.managing ? this.renderAdd() : nothing}
      ${others
        ? html`<button
            type="button"
            data-testid="gateway-manage"
            aria-expanded=${this.managing ? 'true' : 'false'}
            @click=${() => this.toggleManaging()}
          >
            ${this.managing ? 'Done' : 'Manage gateways…'}
          </button>`
        : nothing}
      ${this.error ? html`<div class="error" role="alert">${this.error}</div>` : nothing}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'gateway-switcher': GatewaySwitcher;
  }
}
