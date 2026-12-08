import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  getResourceNativeOwnerId,
  getResourceWorkspaceKey,
  subscribeResourceCache,
} from '../../resource-cache.js';
import { colors, fonts, radii } from '../../styles/theme-tokens.js';
import {
  ACCOUNT_PROFILES_PREF_CHANGED,
  ACCOUNT_PROFILES_PREF_KEY,
  DISPATCH_TRANSPORT_PREF_CHANGED,
  DISPATCH_TRANSPORT_PREF_KEY,
  type PreferredDispatchTransport,
  readPreferredDispatchTransportSource,
  readShowAccountProfiles,
  resolveDispatchPreferenceScope,
  writePreferredDispatchTransport,
  writeShowAccountProfiles,
} from '../../utils/ui-preferences-storage.js';
import { renderChatGlyph } from '../shared/chat-icon.js';

interface TransportOption {
  readonly id: PreferredDispatchTransport;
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
  @state() private _savedTransport: PreferredDispatchTransport | null = null;
  @state() private _savedScope: 'scoped' | 'client' | 'none' = 'none';
  @state() private _showAccountProfiles = false;
  @state() private _scopeKey: string | undefined = undefined;
  private _unsubResource?: () => void;

  protected override createRenderRoot() {
    return this;
  }

  private _syncPreference(): void {
    const scopeKey = resolveDispatchPreferenceScope(
      getResourceNativeOwnerId(),
      getResourceWorkspaceKey(),
    );
    this._scopeKey = scopeKey;
    const saved = readPreferredDispatchTransportSource(scopeKey);
    this._savedTransport = saved.transport;
    this._savedScope = saved.scope;
    this._showAccountProfiles = readShowAccountProfiles(scopeKey);
  }

  private _onPrefChanged = () => {
    this._syncPreference();
  };

  private _onStorage = (event: StorageEvent) => {
    if (
      !event.key ||
      event.key.startsWith(DISPATCH_TRANSPORT_PREF_KEY) ||
      event.key.startsWith(ACCOUNT_PROFILES_PREF_KEY)
    ) {
      this._syncPreference();
    }
  };

  override connectedCallback(): void {
    super.connectedCallback();
    this._syncPreference();
    this._unsubResource = subscribeResourceCache(() => this._syncPreference());
    window.addEventListener(DISPATCH_TRANSPORT_PREF_CHANGED, this._onPrefChanged);
    window.addEventListener(ACCOUNT_PROFILES_PREF_CHANGED, this._onPrefChanged);
    window.addEventListener('storage', this._onStorage);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this._unsubResource?.();
    this._unsubResource = undefined;
    window.removeEventListener(DISPATCH_TRANSPORT_PREF_CHANGED, this._onPrefChanged);
    window.removeEventListener(ACCOUNT_PROFILES_PREF_CHANGED, this._onPrefChanged);
    window.removeEventListener('storage', this._onStorage);
  }

  selectTransport(transport: PreferredDispatchTransport): void {
    writePreferredDispatchTransport(transport, this._scopeKey);
    this._syncPreference();
  }

  setShowAccountProfiles(enabled: boolean): void {
    writeShowAccountProfiles(enabled, this._scopeKey);
    this._syncPreference();
  }

  override render() {
    const effective: PreferredDispatchTransport = this._savedTransport ?? 'native';
    const scopeCaption =
      this._savedScope === 'scoped'
        ? 'Saved for this account on this browser'
        : this._savedScope === 'client'
          ? 'Saved for this browser'
          : 'Default (Farmslot Chat when supported)';
    return html`
      <style>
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
      <div class="cp-section" data-testid="cc-settings-dispatch">
        <div class="cp-section-title">Dispatch</div>
        <div class="cp-auto-card">
          <div class="cp-auto-card-head">
            <div>
              <div class="cp-auto-title">Default Dispatch Interface</div>
              <div class="cp-auto-subtitle">
                Choose the worker interface preselected when you open Dispatch. Project workflow
                defaults (such as QA or Review) take precedence, and Dispatch falls back to CLI
                Terminal if a runner does not support Farmslot Chat.
              </div>
              <div class="dp-scope-note" data-testid="cc-settings-dispatch-scope">
                ${scopeCaption}
              </div>
            </div>
            <div
              class="dp-segment"
              role="group"
              aria-label="Default Dispatch Interface"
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
                    @click=${() => this.selectTransport(option.id)}
                  >
                    ${option.id === 'native' ? renderChatGlyph(12) : nothing}${option.label}
                  </button>
                `,
              )}
            </div>
          </div>
          <div class="cp-auto-card-head cp-feature-row" data-testid="cc-settings-account-profiles">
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
