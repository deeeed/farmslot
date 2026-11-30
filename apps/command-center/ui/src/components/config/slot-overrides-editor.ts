import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type ConfigSlotUpdateParams,
  Methods,
  type SlotFixtureOverrides,
  slotFixtureOverridesProblems,
  type SlotTemplateVars,
  slotTemplateVarsProblems,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { colors, fonts, spacing } from '../../styles/theme-tokens.js';

const basename = (value: string) => value.split('/').pop() || value;

/** Parses one JSON-object textarea; the protocol check names what the gateway would refuse. */
function parseMap(text: string, problemsOf: (raw: unknown) => string[]): Record<string, string> {
  const raw: unknown = text.trim() ? JSON.parse(text) : {};
  const problems = problemsOf(raw);
  if (problems.length > 0) throw new Error(problems.join('; '));
  return raw as Record<string, string>;
}

/** A slot's fixture overrides and vars: badge + list, with an inline editor saved through config.slot.update. */
@customElement('slot-overrides-editor')
export class SlotOverridesEditor extends LitElement {
  @property() slotId = '';
  @property({ attribute: false }) fixtureOverrides?: SlotFixtureOverrides;
  @property({ attribute: false }) vars?: SlotTemplateVars;
  @property({ type: Boolean }) configurationReady = true;

  @state() private _editing = false;
  @state() private _overridesText = '';
  @state() private _varsText = '';
  @state() private _error = '';
  @state() private _saving = false;

  static styles = css`
    :host {
      display: block;
      font-size: ${unsafeCSS(fonts.sizeXs)};
    }
    .badge {
      display: inline-block;
      padding: 0 ${unsafeCSS(spacing.sm)};
      border: 1px solid ${unsafeCSS(colors.statusWarn)};
      color: ${unsafeCSS(colors.statusWarn)};
      border-radius: 3px;
      margin-right: ${unsafeCSS(spacing.sm)};
    }
    ul {
      margin: ${unsafeCSS(spacing.xs)} 0;
      padding-left: ${unsafeCSS(spacing.lg)};
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .muted {
      color: ${unsafeCSS(colors.textMuted)};
    }
    label {
      display: block;
      margin-top: ${unsafeCSS(spacing.sm)};
      color: ${unsafeCSS(colors.textSecondary)};
    }
    textarea {
      width: 100%;
      min-width: 280px;
      min-height: 56px;
      box-sizing: border-box;
      background: ${unsafeCSS(colors.bgInput)};
      color: ${unsafeCSS(colors.textPrimary)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
    }
    button {
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textPrimary)};
      border: 1px solid ${unsafeCSS(colors.accentDim)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      cursor: pointer;
      margin-top: ${unsafeCSS(spacing.sm)};
      margin-right: ${unsafeCSS(spacing.sm)};
    }
    button:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    .error {
      color: ${unsafeCSS(colors.statusFail)};
      margin-top: ${unsafeCSS(spacing.sm)};
    }
  `;

  private startEditing() {
    this._overridesText = JSON.stringify(this.fixtureOverrides ?? {}, null, 2);
    this._varsText = JSON.stringify(this.vars ?? {}, null, 2);
    this._error = '';
    this._editing = true;
  }

  private async save() {
    if (this._saving) return;
    let update: ConfigSlotUpdateParams['update'];
    try {
      update = {
        fixtureOverrides: parseMap(this._overridesText, slotFixtureOverridesProblems),
        vars: parseMap(this._varsText, slotTemplateVarsProblems),
      };
    } catch (error) {
      this._error = (error as Error).message;
      return;
    }
    this._saving = true;
    this._error = '';
    try {
      await gateway.request(Methods.CONFIG_SLOT_UPDATE, { slotId: this.slotId, update });
      this._editing = false;
    } catch (error) {
      this._error = (error as Error).message;
    } finally {
      this._saving = false;
    }
  }

  private renderSummary() {
    const overrides = Object.entries(this.fixtureOverrides ?? {});
    const vars = Object.entries(this.vars ?? {});
    return html`
      ${overrides.length
        ? html`<span class="badge" data-testid="slot-override-badge">Override</span>
            <ul data-testid="slot-override-list">
              ${overrides.map(
                ([dst, source]) =>
                  html`<li title="${dst} ← ${source}">${basename(dst)} → ${basename(source)}</li>`,
              )}
            </ul>`
        : nothing}
      ${vars.length
        ? html`<ul data-testid="slot-vars-list">
            ${vars.map(([name, value]) => html`<li>${name} = ${value}</li>`)}
          </ul>`
        : nothing}
      ${!overrides.length && !vars.length
        ? html`<span class="muted">pack defaults</span>`
        : nothing}
      <button
        data-testid="slot-overrides-edit"
        ?disabled=${!this.configurationReady || gateway.connectionState !== 'connected'}
        @click=${() => this.startEditing()}
      >
        Edit
      </button>
    `;
  }

  private renderEditor() {
    return html`
      <label
        >fixture_overrides (destination → pack-relative, absolute or ~/ path)
        <textarea
          data-testid="slot-overrides-input"
          spellcheck="false"
          .value=${this._overridesText}
          @input=${(e: Event) => (this._overridesText = (e.target as HTMLTextAreaElement).value)}
        ></textarea>
      </label>
      <label
        >vars
        <textarea
          data-testid="slot-vars-input"
          spellcheck="false"
          .value=${this._varsText}
          @input=${(e: Event) => (this._varsText = (e.target as HTMLTextAreaElement).value)}
        ></textarea>
      </label>
      ${this._error
        ? html`<div class="error" role="alert" data-testid="slot-overrides-error">
            ${this._error}
          </div>`
        : nothing}
      <button
        data-testid="slot-overrides-save"
        ?disabled=${this._saving || !this.configurationReady}
        @click=${() => this.save()}
      >
        ${this._saving ? 'Saving...' : 'Save'}
      </button>
      <button data-testid="slot-overrides-cancel" @click=${() => (this._editing = false)}>
        Cancel
      </button>
    `;
  }

  render() {
    return this._editing ? this.renderEditor() : this.renderSummary();
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'slot-overrides-editor': SlotOverridesEditor;
  }
}
