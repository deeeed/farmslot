import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  Methods,
  type SessionTransport,
  type SessionTransportSettings,
  type SettingKey,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import {
  getResourceNativeOwnerId,
  getResourceWorkspaceKey,
  subscribeResourceCache,
} from '../../resource-cache.js';
import { colors, fonts, radii } from '../../styles/theme-tokens.js';
import {
  ACCOUNT_PROFILES_PREF_CHANGED,
  ACCOUNT_PROFILES_PREF_KEY,
  COMPOSER_PREF_CHANGED,
  COMPOSER_PREF_KEY,
  type ComposerDelivery,
  type ComposerShortcut,
  effectiveSessionTransport,
  readComposerPreferences,
  readShowAccountProfiles,
  resolveDispatchPreferenceScope,
  SESSION_TRANSPORT_QUERY,
  writeComposerPreference,
  writeShowAccountProfiles,
} from '../../utils/ui-preferences-storage.js';
import { renderChatGlyph } from '../shared/chat-icon.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { SettingSpotlightController } from './setting-spotlight.js';

interface TransportOption {
  readonly id: SessionTransport;
  readonly label: string;
  readonly description: string;
}

const TRANSPORT_OPTIONS: readonly TransportOption[] = [
  {
    id: 'native',
    label: 'Chat',
    description: 'Farmslot Chat: structured messages, tools, and approvals inside Farmslot.',
  },
  {
    id: 'tmux',
    label: 'CLI Terminal',
    description: 'Official runner CLI inside a tmux terminal session.',
  },
];

@customElement('dispatch-preferences-section')
export class DispatchPreferencesSection extends LitElement {
  @property({ type: Boolean, attribute: 'composer-only' }) composerOnly = false;
  @state() private _transportSaveError = '';
  @state() private _showAccountProfiles = false;
  @state() private _scopeKey: string | undefined = undefined;
  @state() private _shortcut: ComposerShortcut = 'default';
  @state() private _delivery: ComposerDelivery = 'queue';
  @state() private _composerSaveFailed = false;
  private _unsubResource?: () => void;
  private readonly _transportSettings = new ResourceQueryController<SessionTransportSettings>(
    this,
    undefined,
    () => gateway.isGlobalAdmin,
  );

  constructor() {
    super();
    // The chat popover renders the same rows but is not a settings page.
    new SettingSpotlightController(this, {
      sections: ['dispatch', 'chat-composer'],
      enabled: () => !this.composerOnly,
    });
  }

  protected override createRenderRoot() {
    return this;
  }

  private _syncPreference(): void {
    const scopeKey = resolveDispatchPreferenceScope(
      getResourceNativeOwnerId(),
      getResourceWorkspaceKey(),
    );
    this._scopeKey = scopeKey;
    this._showAccountProfiles = readShowAccountProfiles(scopeKey);
    const composer = readComposerPreferences(scopeKey);
    this._shortcut = composer.shortcut;
    this._delivery = composer.delivery;
  }

  private _onPrefChanged = () => {
    this._syncPreference();
  };

  private _onStorage = (event: StorageEvent) => {
    if (
      !event.key ||
      event.key.startsWith(COMPOSER_PREF_KEY) ||
      event.key.startsWith(ACCOUNT_PROFILES_PREF_KEY)
    ) {
      this._syncPreference();
    }
  };

  override connectedCallback(): void {
    super.connectedCallback();
    this._syncPreference();
    this._transportSettings.setQuery(SESSION_TRANSPORT_QUERY);
    this._unsubResource = subscribeResourceCache(() => this._syncPreference());
    window.addEventListener(ACCOUNT_PROFILES_PREF_CHANGED, this._onPrefChanged);
    window.addEventListener(COMPOSER_PREF_CHANGED, this._onPrefChanged);
    window.addEventListener('storage', this._onStorage);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this._unsubResource?.();
    this._unsubResource = undefined;
    window.removeEventListener(ACCOUNT_PROFILES_PREF_CHANGED, this._onPrefChanged);
    window.removeEventListener(COMPOSER_PREF_CHANGED, this._onPrefChanged);
    window.removeEventListener('storage', this._onStorage);
  }

  async selectTransport(transport: SessionTransport): Promise<void> {
    this._transportSaveError = '';
    try {
      await gateway.request<SessionTransportSettings>(Methods.CONFIG_SESSION_TRANSPORT_SET, {
        defaultTransport: transport,
      });
    } catch (error) {
      this._transportSaveError = error instanceof Error ? error.message : String(error);
    }
  }

  setShowAccountProfiles(enabled: boolean): void {
    writeShowAccountProfiles(enabled, this._scopeKey);
    this._syncPreference();
  }

  private _composerChoice<T extends string>(
    settingId: SettingKey,
    title: string,
    description: string,
    options: readonly T[],
    selected: T,
    save: (value: T) => boolean,
  ) {
    return html`<div class="cp-auto-card-head cp-feature-row" data-setting-id=${settingId}>
      <div>
        <div class="cp-auto-title">${title}</div>
        <div class="cp-auto-subtitle">${description}</div>
      </div>
      <div class="dp-segment" role="group" aria-label=${title}>
        ${options.map(
          (option) => html`
            <button
              type="button"
              class="dp-segment-btn ${selected === option ? 'active' : ''}"
              aria-pressed=${String(selected === option)}
              @click=${() => {
                this._composerSaveFailed = !save(option);
              }}
            >
              ${option[0].toUpperCase() + option.slice(1)}
            </button>
          `,
        )}
      </div>
    </div>`;
  }

  private _renderChatPreferences() {
    return html`
      <div class="cp-section" data-settings-section="chat-composer">
        ${this.composerOnly ? nothing : html`<div class="cp-section-title">Chat composer</div>`}
        <div class="cp-auto-card">
          ${this._composerChoice<ComposerShortcut>(
            'chat.composer.shortcut',
            'Send shortcut',
            'Default uses Enter for new chats and Ctrl/⌘ + Enter for replies. Choose a shortcut for both. The other key inserts a line break. When the slash menu is open, Enter selects a command.',
            ['default', 'Enter', 'Shift+Enter'],
            this._shortcut,
            (shortcut) => writeComposerPreference({ shortcut }, this._scopeKey),
          )}
          ${this._composerChoice<ComposerDelivery>(
            'chat.composer.delivery',
            'While a turn is running',
            'Queue (default) waits for the next turn. Steer updates the current turn and may interrupt it. Chats without steering always queue.',
            ['queue', 'steer'],
            this._delivery,
            (delivery) => writeComposerPreference({ delivery }, this._scopeKey),
          )}
          ${this._composerSaveFailed
            ? html`<div role="alert">Could not save chat preferences in this browser.</div>`
            : nothing}
        </div>
      </div>
    `;
  }

  override render() {
    return html`
      <style>
        dispatch-preferences-section[composer-only] .cp-auto-card-head {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: 8px;
          margin-top: 10px;
        }
        dispatch-preferences-section[composer-only] .cp-auto-card-head > div:first-child {
          flex: 1 1 280px;
        }
        dispatch-preferences-section[composer-only] .cp-auto-subtitle {
          color: ${colors.textSecondary};
          font-size: ${fonts.sizeXs};
        }
        dispatch-preferences-section .dp-segment {
          display: inline-flex;
          border: 1px solid ${colors.bgCardHover};
          border-radius: ${radii.sm};
          background: ${colors.bgInput};
          padding: 2px;
          gap: 2px;
          flex-shrink: 0;
        }
        dispatch-preferences-section .dp-segment-btn {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          border: 1px solid transparent;
          border-radius: 3px;
          background: transparent;
          color: ${colors.textSecondary};
          font-family: ${fonts.mono};
          font-size: ${fonts.sizeXs};
          padding: 5px 10px;
          cursor: pointer;
          white-space: nowrap;
        }
        dispatch-preferences-section .dp-segment-btn:hover {
          color: ${colors.textPrimary};
        }
        dispatch-preferences-section .dp-segment-btn.active {
          border-color: ${colors.accent};
          background: ${colors.accent}22;
          color: ${colors.accent};
          font-weight: 600;
        }
        dispatch-preferences-section .dp-scope-note {
          font-size: 10px;
          color: ${colors.textMuted};
          margin-top: 4px;
        }
      </style>
      ${this.composerOnly ? nothing : this._renderDispatchPreferences()}
      ${this._renderChatPreferences()}
    `;
  }

  private _renderDispatchPreferences() {
    const settings = this._transportSettings.state.data;
    const effective = effectiveSessionTransport(settings);
    const editable = gateway.isGlobalAdmin && this._transportSettings.ready;
    const scopeCaption = settings?.configured
      ? 'Saved on the gateway for every client'
      : 'Default (Farmslot Chat when supported)';
    return html`
      <div class="cp-section" data-testid="cc-settings-dispatch" data-settings-section="dispatch">
        <div class="cp-section-title">Dispatch</div>
        <div class="cp-auto-card">
          <div class="cp-auto-card-head" data-setting-id="dispatch.sessionTransport">
            <div>
              <div class="cp-auto-title">Default Session Interface</div>
              <div class="cp-auto-subtitle">
                Interface for new runs from Dispatch and Run Flow, and for roadmap and backlog
                refinement, shared with Companion and the CLI. Freeform chats always use Farmslot
                Chat. Project workflow defaults (such as QA or Review) take precedence, and a runner
                without Farmslot Chat support uses CLI Terminal.
              </div>
              <div class="dp-scope-note" data-testid="cc-settings-dispatch-scope">
                ${scopeCaption}
              </div>
            </div>
            <div
              class="dp-segment"
              role="group"
              aria-label="Default Session Interface"
              data-testid="cc-settings-dispatch-transport"
            >
              ${TRANSPORT_OPTIONS.map(
                (option) => html`
                  <button
                    type="button"
                    class="dp-segment-btn ${effective === option.id ? 'active' : ''}"
                    data-transport=${option.id}
                    data-testid=${`cc-settings-dispatch-transport-${option.id}`}
                    aria-pressed=${String(effective === option.id)}
                    title=${option.description}
                    ?disabled=${!editable}
                    @click=${() => void this.selectTransport(option.id)}
                  >
                    ${option.id === 'native' ? renderChatGlyph(12) : nothing}${option.label}
                  </button>
                `,
              )}
            </div>
          </div>
          ${this._transportSaveError
            ? html`<div role="alert">${this._transportSaveError}</div>`
            : nothing}
          <div
            class="cp-auto-card-head cp-feature-row"
            data-testid="cc-settings-account-profiles"
            data-setting-id="ui.showAccountProfiles"
          >
            <div>
              <div class="cp-auto-title">Show multi-account runner profiles</div>
              <div class="cp-auto-subtitle">
                Always show the Account profile selector in Dispatch and New Session even when using
                the node default account. Auto-appears automatically once a named profile exists.
              </div>
            </div>
            <label class="cp-switch-row">
              <input
                type="checkbox"
                data-testid="cc-settings-show-account-profiles"
                .checked=${this._showAccountProfiles}
                @change=${(event: Event) =>
                  this.setShowAccountProfiles((event.target as HTMLInputElement).checked)}
              />
              ${this._showAccountProfiles ? 'Enabled' : 'Disabled'}
            </label>
          </div>
        </div>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'dispatch-preferences-section': DispatchPreferencesSection;
  }
}
