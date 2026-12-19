import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property } from 'lit/decorators.js';

import { colors, fonts } from '../../styles/theme-tokens.js';
import {
  isWorkspacePinned,
  PINNED_SLOTS_CHANGED,
  type WorkspacePinTarget,
} from '../../utils/pinned-slots.js';
import {
  isCopilotSidebarPinned,
  setCopilotSidebarPinned,
  togglePinnedWorkspace,
} from '../../utils/pinned-slots-edit.js';

/**
 * The same pin control for slots, worktree runs, native sessions and their headers. With `copilot`
 * it pins the Co-Pilot shortcut itself, which follows the runtime across session rollovers.
 */
@customElement('workspace-pin')
export class WorkspacePin extends LitElement {
  @property({ type: Boolean }) copilot = false;
  @property() slotId = '';
  @property() runId = '';
  @property() nativeSessionId = '';
  @property() executionNodeId = '';
  @property() workspaceScope = '';
  @property() label = '';
  private readonly changed = () => this.requestUpdate();

  static styles = css`
    :host {
      display: inline-flex;
      vertical-align: middle;
    }
    button {
      color: ${unsafeCSS(colors.textMuted)};
      background: transparent;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 4px;
      padding: 2px 6px;
      cursor: pointer;
      font: 11px ${unsafeCSS(fonts.mono)};
    }
    button[aria-pressed='true'] {
      color: ${unsafeCSS(colors.accent)};
      border-color: currentColor;
    }
  `;
  connectedCallback() {
    super.connectedCallback();
    window.addEventListener(PINNED_SLOTS_CHANGED, this.changed);
  }
  disconnectedCallback() {
    window.removeEventListener(PINNED_SLOTS_CHANGED, this.changed);
    super.disconnectedCallback();
  }
  private renderCopilot() {
    const pinned = isCopilotSidebarPinned();
    return html`<button
      type="button"
      aria-pressed=${pinned}
      title=${pinned ? 'Unpin Co-Pilot from the sidebar' : 'Pin Co-Pilot to the sidebar'}
      @click=${(event: Event) => {
        event.stopPropagation();
        setCopilotSidebarPinned(!pinned);
        this.dispatchEvent(new CustomEvent('pin-changed', { bubbles: true, composed: true }));
      }}
    >
      ${pinned ? 'Pinned' : 'Pin to sidebar'}
    </button>`;
  }
  render() {
    if (this.copilot) return this.renderCopilot();
    const workspaceScope = this.workspaceScope.trim() || undefined;
    const target: WorkspacePinTarget | null = this.slotId
      ? { slotId: this.slotId }
      : this.runId
        ? { runId: this.runId }
        : this.nativeSessionId && this.executionNodeId
          ? {
              nativeSessionId: this.nativeSessionId,
              executionNodeId: this.executionNodeId,
              ...(workspaceScope ? { workspaceScope } : {}),
            }
          : null;
    if (!target) return nothing;
    const pinned = isWorkspacePinned(target);
    const kind = 'nativeSessionId' in target ? 'session' : 'workspace';
    return html`<button
      type="button"
      aria-pressed=${pinned}
      title=${pinned ? `Unpin ${kind}` : `Pin ${kind}`}
      @click=${(event: Event) => {
        event.stopPropagation();
        togglePinnedWorkspace(target, this.label || undefined);
        this.dispatchEvent(new CustomEvent('pin-changed', { bubbles: true, composed: true }));
      }}
    >
      ${pinned ? 'Pinned' : '+ Pin'}
    </button>`;
  }
}
