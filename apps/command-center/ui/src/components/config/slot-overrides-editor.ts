import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { Methods, type SlotFixtureOverrides, type SlotTemplateVars } from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { colors, fonts, spacing } from '../../styles/theme-tokens.js';

import { configText } from './config-contrast.js';
import { canonicalSlotOverrideMap, planSlotOverridesSave } from './slot-overrides-save.js';

const basename = (value: string) => value.split('/').pop() || value;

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
  private _initialOverridesCanonical = '{}';
  private _initialVarsCanonical = '{}';
  private _acknowledgedConflictKey = '';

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
      color: ${unsafeCSS(configText.muted)};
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
    this._initialOverridesCanonical = canonicalSlotOverrideMap(this.fixtureOverrides);
    this._initialVarsCanonical = canonicalSlotOverrideMap(this.vars);
    this._acknowledgedConflictKey = '';
    this._error = '';
    this._editing = true;
  }

  private async save() {
    if (this._saving) return;
    let plan: ReturnType<typeof planSlotOverridesSave>;
    try {
      plan = planSlotOverridesSave({
        overridesText: this._overridesText,
        varsText: this._varsText,
        initialOverridesCanonical: this._initialOverridesCanonical,
        initialVarsCanonical: this._initialVarsCanonical,
        liveOverrides: this.fixtureOverrides,
        liveVars: this.vars,
        acknowledgedConflictKey: this._acknowledgedConflictKey,
      });
    } catch (error) {
      this._error = (error as Error).message;
      return;
    }
    if (plan.kind === 'noop') {
      this._editing = false;
      this._error = '';
      return;
    }
    if (plan.kind === 'conflict') {
      this._acknowledgedConflictKey = plan.conflictKey;
      this._error = plan.message;
      return;
    }
    this._saving = true;
    this._error = '';
    try {
      await gateway.request(Methods.CONFIG_SLOT_UPDATE, {
        slotId: this.slotId,
        update: plan.update,
      });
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
