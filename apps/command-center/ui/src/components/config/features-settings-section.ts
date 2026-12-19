import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  type FeatureFlagOverrides,
  type FeatureFlagsMap,
  isFeatureFlagBlockedByDependency,
  listFeatureFlagsForSurface,
} from '@farmslot/protocol';

import {
  FEATURE_FLAGS_CHANGED,
  getFeatureFlagOverrides,
  getFeatureFlags,
  resetFeatureFlagOverrides,
  setFeatureFlagOverride,
} from '../../utils/feature-flags.js';

import { SettingSpotlightController } from './setting-spotlight.js';

/** Settings → Features: per-browser feature flag overrides. */
@customElement('features-settings-section')
export class FeaturesSettingsSection extends LitElement {
  @state() private flags: FeatureFlagsMap = getFeatureFlags();
  @state() private overrides: FeatureFlagOverrides = getFeatureFlagOverrides();

  constructor() {
    super();
    new SettingSpotlightController(this, { sections: ['features'] });
  }

  // Light DOM so the config panel styles apply.
  protected override createRenderRoot() {
    return this;
  }

  private readonly sync = () => {
    this.flags = getFeatureFlags();
    this.overrides = getFeatureFlagOverrides();
  };

  override connectedCallback(): void {
    super.connectedCallback();
    this.sync();
    window.addEventListener(FEATURE_FLAGS_CHANGED, this.sync);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener(FEATURE_FLAGS_CHANGED, this.sync);
  }

  protected override render() {
    return html`
      <div class="cp-section" data-testid="cc-settings-features" data-settings-section="features">
        <div class="cp-section-title cp-section-title--row">
          <span>Features</span>
          <button
            type="button"
            class="cp-reset-link"
            data-testid="cc-feature-flags-reset"
            ?disabled=${Object.keys(this.overrides).length === 0}
            @click=${() => {
              resetFeatureFlagOverrides();
              this.sync();
            }}
          >
            Reset to defaults
          </button>
        </div>
        <div class="cp-auto-card">
          ${listFeatureFlagsForSurface('command-center').map((def) => {
            const blocker = isFeatureFlagBlockedByDependency(this.flags, def.id);
            const checked = this.flags[def.id];
            return html`
              <div
                class="cp-auto-card-head cp-feature-row ${blocker ? 'is-blocked' : ''}"
                data-testid=${`cc-feature-flag-row-${def.id}`}
              >
                <div>
                  <div class="cp-auto-title cp-feature-title">
                    <span>${def.label}</span>
                    ${def.category === 'experimental'
                      ? html`<span class="cp-feature-badge">Experimental</span>`
                      : nothing}
                  </div>
                  <div class="cp-auto-subtitle">${def.description}</div>
                  ${blocker
                    ? html`<div
                        class="cp-feature-dep"
                        data-testid=${`cc-feature-flag-dep-${def.id}`}
                      >
                        Requires ${blocker.label}
                      </div>`
                    : nothing}
                </div>
                <label class="cp-switch-row ${blocker ? 'is-disabled' : ''}">
                  <input
                    type="checkbox"
                    data-testid=${`cc-feature-flag-${def.id}`}
                    .checked=${checked}
                    ?disabled=${Boolean(blocker)}
                    @change=${(e: Event) => {
                      setFeatureFlagOverride(def.id, (e.target as HTMLInputElement).checked);
                      this.sync();
                    }}
                  />
                  ${checked ? 'Enabled' : 'Disabled'}
                </label>
              </div>
            `;
          })}
        </div>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'features-settings-section': FeaturesSettingsSection;
  }
}
