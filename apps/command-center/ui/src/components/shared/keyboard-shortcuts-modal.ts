import { css, html, LitElement, unsafeCSS } from 'lit';
import { customElement, query } from 'lit/decorators.js';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import { APPLE_PLATFORM } from '../../utils/keyboard-chord.js';
import {
  liveShortcutBindings,
  subscribeShortcutBindings,
} from '../../utils/keyboard-shortcuts-store.js';

import { type ShortcutEntry, shortcutGroups } from './keyboard-shortcuts-reference.js';

/** The `?` reference. A native dialog keeps focus inside and gives it back when it closes. */
@customElement('keyboard-shortcuts-modal')
export class KeyboardShortcutsModal extends LitElement {
  @query('dialog') private dialog!: HTMLDialogElement;

  static styles = css`
    dialog {
      width: min(860px, calc(100vw - 32px));
      max-height: min(80vh, 720px);
      padding: 0;
      overflow: auto;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: ${unsafeCSS(radii.lg)};
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textPrimary)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
    }
    dialog::backdrop {
      background: rgba(0, 0, 0, 0.55);
    }
    .body {
      padding: ${unsafeCSS(spacing.xl)};
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: ${unsafeCSS(spacing.lg)};
    }
    h2,
    h3 {
      margin: 0;
      font-size: inherit;
    }
    h3 {
      margin-bottom: ${unsafeCSS(spacing.md)};
      color: ${unsafeCSS(colors.textMuted)};
    }
    .groups {
      columns: 2 320px;
      column-gap: ${unsafeCSS(spacing.xl)};
    }
    section {
      break-inside: avoid;
      margin-bottom: ${unsafeCSS(spacing.xl)};
    }
    dl {
      display: grid;
      grid-template-columns: max-content 1fr;
      gap: 6px 12px;
      margin: 0;
    }
    dd {
      margin: 0;
      color: ${unsafeCSS(colors.textSecondary)};
    }
    kbd,
    button {
      padding: 1px 6px;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: ${unsafeCSS(radii.sm)};
      background: ${unsafeCSS(colors.bgSurface)};
      color: inherit;
      font: inherit;
    }
    button {
      cursor: pointer;
    }
  `;

  private stopBindings?: () => void;

  override connectedCallback(): void {
    super.connectedCallback();
    // A shortcut rebound in Settings, or on another client, shows here while the list is open.
    this.stopBindings = subscribeShortcutBindings(() => this.requestUpdate());
  }

  override disconnectedCallback(): void {
    this.stopBindings?.();
    super.disconnectedCallback();
  }

  protected override firstUpdated(): void {
    this.dialog.showModal();
  }

  private close(): void {
    this.dialog.close();
    this.dispatchEvent(new CustomEvent('dismiss', { bubbles: true, composed: true }));
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    // Handled here, so the same press cannot also close a panel behind the dialog.
    event.preventDefault();
    event.stopPropagation();
    this.close();
  };

  private renderEntry({ id, keys, description }: ShortcutEntry) {
    return html`<dt data-shortcut-id=${id}>
        ${keys.map((key, index) => html`${index ? ' or ' : ''}<kbd>${key}</kbd>`)}
      </dt>
      <dd>${description}</dd>`;
  }

  override render() {
    return html`<dialog
      aria-label="Keyboard shortcuts"
      data-testid="keyboard-shortcuts-modal"
      @keydown=${this.onKeyDown}
      @cancel=${(event: Event) => {
        event.preventDefault();
        this.close();
      }}
      @click=${(event: Event) => {
        // The dialog box is fully covered by .body, so a press on the dialog itself is its backdrop.
        if (event.target === event.currentTarget) this.close();
      }}
    >
      <div class="body">
        <header>
          <h2>Keyboard shortcuts</h2>
          <button type="button" @click=${() => this.close()}>Close (Esc)</button>
        </header>
        <div class="groups">
          ${shortcutGroups(liveShortcutBindings(), APPLE_PLATFORM).map(
            (group) =>
              html`<section>
                <h3>${group.title}</h3>
                <dl>${group.entries.map((entry) => this.renderEntry(entry))}</dl>
              </section>`,
          )}
        </div>
      </div>
    </dialog>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'keyboard-shortcuts-modal': KeyboardShortcutsModal;
  }
}
