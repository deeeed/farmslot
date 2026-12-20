import { css, html, LitElement } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { validViewRoute } from '@farmslot/protocol/surfaces/view-links';

import { isDesktopClient } from '../../desktop-connection.js';

@customElement('copy-view-link')
export class CopyViewLink extends LitElement {
  /** Icon-only button for the top activity bar. */
  @property({ type: Boolean }) compact = false;
  @state() private feedback = '';
  @state() private busy = false;
  private timer?: ReturnType<typeof setTimeout>;

  disconnectedCallback() {
    super.disconnectedCallback();
    clearTimeout(this.timer);
  }

  private async copy() {
    if (this.busy) return;
    clearTimeout(this.timer);
    this.busy = true;
    try {
      if (isDesktopClient()) {
        const copy = window.farmslotDesktop?.copyCurrentLink;
        if (!copy) throw new Error('Update and reopen the desktop app to copy view links.');
        await copy();
      } else {
        await navigator.clipboard.writeText(location.href);
      }
      this.feedback = 'Link copied';
      this.timer = setTimeout(() => {
        this.feedback = '';
      }, 2500);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.feedback =
        validViewRoute(location.hash) && message.includes('URL parameters that cannot be shared')
          ? 'This view is supported by the UI. Update and reopen the desktop app to copy its link.'
          : message;
    } finally {
      this.busy = false;
    }
  }

  static styles = css`
    :host {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    button {
      font: inherit;
      font-size: 11px;
      color: inherit;
      background: transparent;
      border: 1px solid #424959;
      border-radius: 5px;
      padding: 4px 8px;
      cursor: pointer;
      white-space: nowrap;
    }
    button:hover {
      background: #292933;
      color: white;
    }
    button:focus-visible {
      outline: 2px solid #8baeff;
      outline-offset: 2px;
    }
    button:disabled {
      opacity: 0.6;
      cursor: wait;
    }
    span {
      font-size: 11px;
      max-width: 280px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    /* Phone activity bar: show the result below the button instead of growing the bar. */
    @media (max-width: 720px) {
      :host([compact]) {
        position: relative;
      }
      :host([compact]) span:not(:empty) {
        position: absolute;
        top: calc(100% + 4px);
        right: 0;
        z-index: 50;
        padding: 4px 8px;
        border-radius: 5px;
        background: #292933;
        color: white;
      }
    }
  `;

  render() {
    return html`<button
        class="copy-link"
        type="button"
        data-testid="copy-view-link"
        title="Copy a link to open this view in Farmslot"
        aria-label="Copy link"
        ?disabled=${this.busy}
        @click=${() => void this.copy()}
      >
        ${this.compact ? '⧉' : 'Copy link'}
      </button>
      <span role="status" aria-live="polite" title=${this.feedback}>${this.feedback}</span>`;
  }
}
