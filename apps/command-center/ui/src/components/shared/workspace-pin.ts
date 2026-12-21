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

import { fastTooltipStyles } from './fast-tooltip-styles.js';

function renderPinGlyph(pinned: boolean) {
  return html`<svg
    class="pin-glyph"
    width="12"
    height="12"
    viewBox="0 0 24 24"
    fill=${pinned ? 'currentColor' : 'none'}
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="M12 17v5" />
    <path
      d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"
    />
  </svg>`;
}

/**
 * The same pin control for slots, worktree runs, native sessions and their headers. With `copilot`
 * it pins the Co-Pilot shortcut itself, which follows the runtime across session rollovers.
 * Set `compact` in tight headers to render a compact icon toggle with a fast tooltip.
 */
@customElement('workspace-pin')
export class WorkspacePin extends LitElement {
  @property({ type: Boolean }) copilot = false;
  @property({ type: Boolean, reflect: true }) compact = false;
  @property() tooltipPos = '';
  @property() slotId = '';
  @property() runId = '';
  @property() nativeSessionId = '';
  @property() executionNodeId = '';
  @property() workspaceScope = '';
  @property() label = '';
  private readonly changed = () => this.requestUpdate();

  static styles = [
    fastTooltipStyles,
    css`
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
      button:hover {
        color: ${unsafeCSS(colors.accent)};
        border-color: ${unsafeCSS(colors.accent)}66;
        background: ${unsafeCSS(colors.accent)}12;
      }
      button:focus-visible {
        outline: 2px solid ${unsafeCSS(colors.accent)};
        outline-offset: 1px;
      }
      button[aria-pressed='true'] {
        color: ${unsafeCSS(colors.accent)};
        border-color: currentColor;
      }
      :host([compact]) button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 22px;
        height: 22px;
        padding: 0;
        border-color: #2a2a44;
      }
    `,
  ];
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
    const label = pinned ? 'Unpin Co-Pilot from the sidebar' : 'Pin Co-Pilot to the sidebar';
    const useFastTooltip = this.compact || Boolean(this.tooltipPos);
    return html`<button
      type="button"
      aria-pressed=${pinned}
      aria-label=${label}
      title=${useFastTooltip ? nothing : label}
      data-tooltip=${useFastTooltip ? label : nothing}
      data-tooltip-pos=${useFastTooltip ? this.tooltipPos || 'bottom-end' : nothing}
      @click=${(event: Event) => {
        event.stopPropagation();
        setCopilotSidebarPinned(!pinned);
        this.dispatchEvent(new CustomEvent('pin-changed', { bubbles: true, composed: true }));
      }}
    >
      ${this.compact ? renderPinGlyph(pinned) : pinned ? 'Pinned' : 'Pin to sidebar'}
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
    const label = pinned ? `Unpin ${kind}` : `Pin ${kind}`;
    const useFastTooltip = this.compact || Boolean(this.tooltipPos);
    return html`<button
      type="button"
      aria-pressed=${pinned}
      aria-label=${label}
      title=${useFastTooltip ? nothing : label}
      data-tooltip=${useFastTooltip ? label : nothing}
      data-tooltip-pos=${useFastTooltip ? this.tooltipPos || 'bottom-end' : nothing}
      @click=${(event: Event) => {
        event.stopPropagation();
        togglePinnedWorkspace(target, this.label || undefined);
        this.dispatchEvent(new CustomEvent('pin-changed', { bubbles: true, composed: true }));
      }}
    >
      ${this.compact ? renderPinGlyph(pinned) : pinned ? 'Pinned' : '+ Pin'}
    </button>`;
  }
}
