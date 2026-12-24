import { css, html, LitElement, unsafeCSS } from 'lit';
import { customElement } from 'lit/decorators.js';

import '../app-shell/github-account-link.js';

import { colors, fonts } from '../../styles/theme-tokens.js';
import { currentUiPreferenceScope, UiDensityController } from '../../utils/ui-density.js';
import {
  readTerminalClipboardAllowed,
  UI_DENSITY_PRESETS,
  UI_TOOLBAR_CONTROLS,
  type UiDensityPreset,
  type UiToolbarControl,
  writeTerminalClipboardAllowed,
  writeUiDensityPreset,
  writeUiToolbarControl,
} from '../../utils/ui-preferences-storage.js';

import { SETTING_SPOTLIGHT_CSS, SettingSpotlightController } from './setting-spotlight.js';

const PRESET_COPY: Record<UiDensityPreset, { label: string; detail: string }> = {
  minimal: {
    label: 'Minimal',
    detail:
      'Clean canvas. Optional chat and shell controls live in ✦ Quick Actions and the Command Palette.',
  },
  standard: { label: 'Standard', detail: 'Balanced default for chat headers and the shell.' },
  direct: {
    label: 'Direct Access',
    detail: 'Pins every optional button in chat headers plus secondary sidebar shortcuts.',
  },
};

const CONTROL_COPY: Record<UiToolbarControl, string> = {
  skills: 'Skills',
  livePlan: 'Live Plan',
  linkedWork: 'Linked Work',
  workspace: 'Workspace',
  contextMeter: 'Context & Cost meter',
  quickSidekick: 'Quick Sidekick',
  sidebarShortcuts: 'Secondary sidebar shortcuts',
};

/** Settings → Interface & Toolbar: per-user density presets and per-control visibility. */
@customElement('interface-toolbar-settings')
export class InterfaceToolbarSettings extends LitElement {
  private readonly density = new UiDensityController(this);

  constructor() {
    super();
    new SettingSpotlightController(this, { sections: ['interface'] });
  }

  static styles = css`
    ${unsafeCSS(SETTING_SPOTLIGHT_CSS)}
    :host {
      display: block;
      padding: 16px;
      max-width: 760px;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: 12px;
      color: ${unsafeCSS(colors.textSecondary)};
    }
    h2 {
      font-size: 14px;
      color: ${unsafeCSS(colors.textPrimary)};
      margin: 0 0 4px;
    }
    h3 {
      font-size: 12px;
      color: ${unsafeCSS(colors.textPrimary)};
      margin: 18px 0 8px;
    }
    p {
      margin: 0 0 12px;
    }
    .presets {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 8px;
    }
    .preset {
      display: flex;
      flex-direction: column;
      text-align: left;
      font: inherit;
      color: inherit;
      background: ${unsafeCSS(colors.bgCard)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 8px;
      padding: 10px;
      cursor: pointer;
    }
    .preset[aria-pressed='true'] {
      border-color: ${unsafeCSS(colors.accent)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .preset strong {
      display: block;
      margin-bottom: 4px;
      color: ${unsafeCSS(colors.textPrimary)};
    }
    label {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 4px 0;
      cursor: pointer;
    }
  `;

  render() {
    const prefs = this.density.value;
    const scope = currentUiPreferenceScope();
    const customized = Object.keys(prefs.overrides).length > 0;
    return html`
      <h2 data-settings-section="interface">Interface &amp; Toolbar</h2>
      <p>
        Saved in this browser for your account. Hidden controls stay reachable through ✦ Quick
        Actions and the Command Palette.
      </p>
      <div class="presets" role="group" aria-label="Density preset" data-setting-id="ui.density">
        ${UI_DENSITY_PRESETS.map(
          (preset) =>
            html`<button
              type="button"
              class="preset"
              data-testid=${`ui-density-preset-${preset}`}
              aria-pressed=${prefs.preset === preset ? 'true' : 'false'}
              @click=${() => writeUiDensityPreset(preset, scope)}
            >
              <strong
                >${PRESET_COPY[preset].label}${prefs.preset === preset && customized
                  ? ' (customized)'
                  : ''}</strong
              >
              ${PRESET_COPY[preset].detail}
            </button>`,
        )}
      </div>
      <github-account-link></github-account-link>
      <h3>Controls</h3>
      ${UI_TOOLBAR_CONTROLS.map(
        (control) =>
          html`<label>
            <input
              type="checkbox"
              data-testid=${`ui-toolbar-control-${control}`}
              .checked=${prefs.controls[control]}
              @change=${(event: Event) =>
                writeUiToolbarControl(control, (event.target as HTMLInputElement).checked, scope)}
            />
            ${CONTROL_COPY[control]}
          </label>`,
      )}
      <h3>Terminal</h3>
      <label>
        <input
          type="checkbox"
          data-testid="ui-terminal-clipboard"
          .checked=${readTerminalClipboardAllowed(scope)}
          @change=${(event: Event) =>
            writeTerminalClipboardAllowed((event.target as HTMLInputElement).checked, scope)}
        />
        Let terminal programs write to the clipboard (OSC 52)
      </label>
      <p>
        Off by default, because a program or remote host shown in a terminal could replace what you
        copied. tmux copy mode needs it; selecting text with the mouse does not.
      </p>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'interface-toolbar-settings': InterfaceToolbarSettings;
  }
}
