import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property } from 'lit/decorators.js';

import type { NativeSessionWorktree } from '@farmslot/protocol';

import { colors, radii } from '../../styles/theme-tokens.js';

/** Starts the chat in a new Git worktree of the chosen folder, on its own branch. */
@customElement('native-worktree-option')
export class NativeWorktreeOption extends LitElement {
  @property({ attribute: false }) value?: NativeSessionWorktree;

  static styles = css`
    :host {
      display: block;
      padding: 10px 16px;
      border-bottom: 1px solid #24243e;
      font-size: 12px;
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .toggle {
      display: flex;
      align-items: center;
      gap: 10px;
      min-height: 32px;
      cursor: pointer;
    }
    .toggle input {
      flex: none;
      width: 16px;
      height: 16px;
      margin: 0;
      accent-color: ${unsafeCSS(colors.accent)};
    }
    .toggle strong {
      display: block;
    }
    .hint,
    .field span {
      font-size: 11px;
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .fields {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 8px;
      margin-top: 8px;
    }
    .field {
      display: grid;
      gap: 4px;
      min-width: 0;
    }
    .field input {
      box-sizing: border-box;
      width: 100%;
      padding: 7px 10px;
      font: inherit;
      color: ${unsafeCSS(colors.textPrimary)};
      background: ${unsafeCSS(colors.bgInput)};
      border: 1px solid #30304d;
      border-radius: ${unsafeCSS(radii.md)};
    }
    .field input::placeholder {
      color: ${unsafeCSS(colors.textSecondary)};
      opacity: 1;
    }
    input:focus-visible {
      outline: 2px solid ${unsafeCSS(colors.accentHover)};
      outline-offset: 1px;
    }
  `;

  private emit(value: NativeSessionWorktree | undefined) {
    this.value = value;
    this.dispatchEvent(
      new CustomEvent<NativeSessionWorktree | undefined>('worktree-change', {
        detail: value,
        bubbles: true,
        composed: true,
      }),
    );
  }

  private renderField(key: 'base' | 'branch', label: string, placeholder: string) {
    return html`<label class="field"
      ><span>${label}</span
      ><input
        type="text"
        data-testid=${`native-worktree-${key}`}
        autocapitalize="none"
        spellcheck="false"
        placeholder=${placeholder}
        .value=${this.value?.[key] ?? ''}
        @input=${(event: Event) => {
          event.stopPropagation();
          const { [key]: _replaced, ...rest } = this.value ?? {};
          const text = (event.target as HTMLInputElement).value.trim();
          this.emit(text ? { ...rest, [key]: text } : rest);
        }}
    /></label>`;
  }

  override render() {
    return html`<label class="toggle"
        ><input
          type="checkbox"
          data-testid="native-worktree-toggle"
          .checked=${Boolean(this.value)}
          @change=${(event: Event) => {
            event.stopPropagation();
            this.emit((event.target as HTMLInputElement).checked ? {} : undefined);
          }}
        /><span
          ><strong>New worktree</strong
          ><span class="hint">Work in a separate copy of the repository, on its own branch.</span>
        </span></label
      >
      ${this.value
        ? html`<div class="fields">
            ${this.renderField('base', 'Start from', 'Current commit')}
            ${this.renderField('branch', 'New branch', 'Named for you')}
          </div>`
        : nothing}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-worktree-option': NativeWorktreeOption;
  }
}
