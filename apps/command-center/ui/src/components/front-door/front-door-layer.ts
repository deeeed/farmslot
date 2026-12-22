import { css, html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, query, state } from 'lit/decorators.js';

import './command-bar.js';

import type { FrontDoorSurface } from '../../utils/keyboard-shortcuts-registry.js';
import type { AppShellHost } from '../app-shell/types.js';

import type { CommandBar, CommandBarMode } from './command-bar.js';
import type { LeadSessions } from './lead-mode-model.js';

/** The Command Bar over a page that has none of its own, and the Quick Shell drawer. */
@customElement('front-door-layer')
export class FrontDoorLayer extends LitElement {
  @property({ attribute: false }) shell?: AppShellHost;
  @property({ attribute: false }) sessions: LeadSessions = new Map();
  @state() barOpen = false;
  @state() private shellReady = false;
  @state() private error = '';
  @query('dialog') private dialog?: HTMLDialogElement;
  @query('command-bar') private bar?: CommandBar;

  static styles = css`
    dialog {
      width: min(820px, calc(100vw - 24px));
      max-width: none;
      max-height: none;
      margin: 9vh auto auto;
      padding: 0;
      border: 0;
      overflow: visible;
      background: transparent;
    }
    dialog::backdrop {
      background: rgb(0 0 0 / 55%);
    }
    .error {
      position: fixed;
      right: 12px;
      bottom: 12px;
      z-index: 44;
      color: #ef4444;
    }
  `;

  async open(surface: Exclude<FrontDoorSurface, 'fleet'>, node = ''): Promise<void> {
    if (surface === 'shell') {
      await this.openShell(node);
      return;
    }
    const mode: CommandBarMode = surface === 'idea' ? 'idea' : 'chat';
    const home = document.querySelector('progress-home');
    if (home) {
      await home.focusBar(mode);
      return;
    }
    // The key that opened the bar closes it; the other one switches what it does.
    if (this.barOpen && this.bar?.currentMode === mode) {
      this.closeBar();
      return;
    }
    this.barOpen = true;
    await this.updateComplete;
    await this.bar?.focusBar(mode);
  }

  /** A closed dialog gives the focus back to where it was. */
  closeBar(): void {
    this.dialog?.close();
    this.barOpen = false;
  }

  private async openShell(node: string): Promise<void> {
    this.closeBar();
    this.error = '';
    try {
      await import('./quick-shell-drawer.js');
    } catch (error) {
      this.error = `Quick Shell did not load: ${error instanceof Error ? error.message : String(error)}`;
      return;
    }
    this.shellReady = true;
    await this.updateComplete;
    this.renderRoot.querySelector('quick-shell-drawer')?.show(node);
  }

  protected override updated(changed: PropertyValues): void {
    if (changed.has('barOpen') && this.barOpen) this.dialog?.showModal();
  }

  override render() {
    return html`${this.barOpen
      ? html`<dialog
          aria-label="Command Bar"
          data-testid="command-bar-overlay"
          @close=${() => {
            this.barOpen = false;
          }}
          @click=${(event: MouseEvent) => {
            // Only the backdrop has the dialog itself as its target.
            if (event.target === this.dialog) this.closeBar();
          }}
        >
          <command-bar
            .shell=${this.shell}
            .sessions=${this.sessions}
            @done=${() => this.closeBar()}
          ></command-bar>
        </dialog>`
      : nothing}
    ${this.shellReady ? html`<quick-shell-drawer></quick-shell-drawer>` : nothing}
    ${this.error ? html`<p class="error" role="alert">${this.error}</p>` : nothing}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'front-door-layer': FrontDoorLayer;
  }
}
