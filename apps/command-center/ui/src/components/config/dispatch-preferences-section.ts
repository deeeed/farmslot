import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { live } from 'lit/directives/live.js';

import {
  DEFAULT_OPERATOR_UI_PREFERENCES,
  Methods,
  type OperatorUiPreferences,
  type SessionTransport,
  type SessionTransportSettings,
  type SettingKey,
} from '@farmslot/protocol';
import { ChapterModelChoice } from '@farmslot/review-dispatch';

import '../shared/review-dispatch-picker.js';
import './voice-dictation-settings.js';

import { gateway } from '../../gateway-client.js';
import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import {
  type ComposerDelivery,
  type ComposerShortcut,
  operatorPrefsSyncError,
  readOperatorPrefs,
  saveOperatorPrefs,
  subscribeOperatorPrefs,
} from '../../utils/operator-prefs.js';
import {
  effectiveSessionTransport,
  SESSION_TRANSPORT_QUERY,
} from '../../utils/ui-preferences-storage.js';
import { renderChatGlyph } from '../shared/chat-icon.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { configText } from './config-contrast.js';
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
  @state() private _preferences = DEFAULT_OPERATOR_UI_PREFERENCES;
  @state() private _preferenceError = '';
  private _stopPreferences?: () => void;
  private readonly _chapterModel = new ChapterModelChoice();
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

  private readonly _syncPreferences = (): void => {
    this._preferences = readOperatorPrefs();
    this._chapterModel.show(this._preferences['chat.chapters.model'] || null, null);
    this._preferenceError = operatorPrefsSyncError();
  };

  override connectedCallback(): void {
    super.connectedCallback();
    this._syncPreferences();
    this._transportSettings.setQuery(SESSION_TRANSPORT_QUERY);
    this._stopPreferences = subscribeOperatorPrefs(this._syncPreferences);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this._stopPreferences?.();
    this._stopPreferences = undefined;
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

  private async _save(preferences: Partial<OperatorUiPreferences>): Promise<void> {
    try {
      await saveOperatorPrefs(preferences);
      this._preferenceError = '';
    } catch (error) {
      this._preferenceError = error instanceof Error ? error.message : String(error);
    }
  }

  private readonly _saveChapterModel = (event: Event): void => {
    event.stopPropagation();
    if (this._chapterModel.error) this.requestUpdate();
    else void this._save({ 'chat.chapters.model': this._chapterModel.model ?? '' });
  };

  private _renderPreferenceError() {
    // Read from the choice: every gateway notice re-reads the preferences and their error.
    const error = this._chapterModel.error || this._preferenceError;
    return error
      ? html`<div role="alert" data-testid="cc-settings-preference-error">${error}</div>`
      : nothing;
  }

  private _composerChoice<T extends string>(
    settingId: SettingKey,
    title: string,
    description: string,
    options: readonly T[],
    selected: T,
    save: (value: T) => Promise<void>,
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
              @click=${() => void save(option)}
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
            this._preferences['chat.composer.shortcut'],
            (shortcut) => this._save({ 'chat.composer.shortcut': shortcut }),
          )}
          ${this._composerChoice<ComposerDelivery>(
            'chat.composer.delivery',
            'While a turn is running',
            'Queue (default) waits for the next turn. Steer updates the current turn and may interrupt it. Chats without steering always queue.',
            ['queue', 'steer'],
            this._preferences['chat.composer.delivery'],
            (delivery) => this._save({ 'chat.composer.delivery': delivery }),
          )}
          <voice-dictation-settings></voice-dictation-settings>
          ${this.composerOnly ? nothing : this._renderQuotaResumePreference()}
          ${this.composerOnly ? nothing : this._renderChapterPreferences()}
          ${this._renderPreferenceError()}
        </div>
      </div>
    `;
  }

  private _renderQuotaResumePreference() {
    const enabled = this._preferences['chat.quota.autoResume'];
    return html`<div
      class="cp-auto-card-head cp-feature-row"
      data-setting-id="chat.quota.autoResume"
    >
      <div>
        <div class="cp-auto-title">Resume rate-limited chats</div>
        <div class="cp-auto-subtitle">
          When a chat stops on its account's usage limit, the gateway sends one message to continue
          it after the limit resets. Off by default; each chat also offers this on its own.
        </div>
      </div>
      <label class="cp-switch-row">
        <input
          type="checkbox"
          data-testid="cc-settings-quota-auto-resume"
          .checked=${live(enabled)}
          @change=${(event: Event) =>
            void this._save({
              'chat.quota.autoResume': (event.target as HTMLInputElement).checked,
            }).then(() => this.requestUpdate())}
        />
        ${enabled ? 'Enabled' : 'Disabled'}
      </label>
    </div>`;
  }

  private _renderChapterPreferences() {
    const enabled = this._preferences['chat.chapters.enabled'];
    return html`<div
        class="cp-auto-card-head cp-feature-row"
        data-setting-id="chat.chapters.enabled"
      >
        <div>
          <div class="cp-auto-title">Chapter titles</div>
          <div class="cp-auto-subtitle">
            Title the parts of a long chat. When on, the gateway sends your messages, the start and
            end of answers, and tool and file names to the model below. Tool output is never sent.
          </div>
        </div>
        <label class="cp-switch-row">
          <input
            type="checkbox"
            data-testid="cc-settings-chapters-enabled"
            .checked=${live(enabled)}
            @change=${(event: Event) =>
              void this._save({
                'chat.chapters.enabled': (event.target as HTMLInputElement).checked,
              }).then(() => this.requestUpdate())}
          />
          ${enabled ? 'Enabled' : 'Disabled'}
        </label>
      </div>
      <div class="cp-auto-card-head cp-feature-row" data-setting-id="chat.chapters.model">
        <div>
          <div class="cp-auto-title">Chapter title model</div>
          <div class="cp-auto-subtitle">
            The default is the gateway's fast model. Write another as provider/model, such as a
            local model served through LiteLLM. A chat can use its own model from its outline.
          </div>
        </div>
        <review-dispatch-picker
          model-only
          class="dp-model"
          role="group"
          aria-label="Chapter title model"
          data-testid="cc-settings-chapters-model"
          .viewModel=${this._chapterModel.picker}
          .discover=${false}
          @review-dispatch-change=${this._saveChapterModel}
        ></review-dispatch-picker>
      </div>`;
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
          color: ${configText.accent};
          font-weight: 600;
        }
        dispatch-preferences-section voice-dictation-settings {
          display: block;
        }
        dispatch-preferences-section .voice-microphones {
          flex: 0 1 auto;
          flex-wrap: wrap;
          max-width: 60%;
        }
        dispatch-preferences-section .cp-feature-row:has(> .voice-microphones) > :first-child {
          flex: 1 1 0;
          min-width: 200px;
        }
        /* The settings after these are siblings of the element around them. */
        dispatch-preferences-section voice-dictation-settings > .cp-feature-row:last-child {
          margin-bottom: ${spacing.md};
          padding-bottom: ${spacing.md};
          border-bottom: 1px solid ${colors.bgCard};
        }
        dispatch-preferences-section voice-dictation-settings a {
          color: ${configText.accent};
        }
        dispatch-preferences-section voice-dictation-settings kbd {
          flex-shrink: 0;
          padding: 1px 6px;
          border: 1px solid ${colors.bgCardHover};
          border-radius: ${radii.sm};
          background: ${colors.bgInput};
          color: ${colors.textPrimary};
          font: inherit;
          font-size: ${fonts.sizeXs};
        }
        dispatch-preferences-section microphone-test,
        dispatch-preferences-section local-voice-model {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: 6px 10px;
          margin-bottom: 12px;
          font-size: ${fonts.sizeXs};
          color: ${colors.textSecondary};
        }
        dispatch-preferences-section local-voice-model progress {
          width: 160px;
          accent-color: ${colors.accent};
        }
        dispatch-preferences-section microphone-test > * {
          min-width: 0;
          overflow-wrap: anywhere;
        }
        dispatch-preferences-section microphone-test > p {
          flex-basis: 100%;
          margin: 0;
        }
        dispatch-preferences-section microphone-test meter {
          width: 160px;
        }
        dispatch-preferences-section .dp-model {
          width: 260px;
          max-width: 100%;
        }
        dispatch-preferences-section .dp-scope-note {
          font-size: 10px;
          color: ${configText.muted};
          margin-top: 4px;
        }
      </style>
      ${this.composerOnly ? nothing : this._renderDispatchPreferences()}
      ${this._renderChatPreferences()}
    `;
  }

  private _renderDispatchPreferences() {
    const settings = this._transportSettings.state.data;
    const showAccountProfiles = this._preferences['ui.showAccountProfiles'];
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
                .checked=${live(showAccountProfiles)}
                @change=${(event: Event) =>
                  void this._save({
                    'ui.showAccountProfiles': (event.target as HTMLInputElement).checked,
                  }).then(() => this.requestUpdate())}
              />
              ${showAccountProfiles ? 'Enabled' : 'Disabled'}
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
