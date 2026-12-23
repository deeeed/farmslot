import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type { LeadMode, NativeSessionInfo } from '@farmslot/protocol';

import { colors, radii } from '../../styles/theme-tokens.js';

import { frontDoorStyles, popoverStyles } from './front-door-styles.js';
import { LeadModeController } from './lead-mode-controller.js';
import {
  findLead,
  leadCandidates,
  leadEnded,
  leadSessionLabel,
  type LeadSessions,
  pinnedLead,
} from './lead-mode-model.js';

/** Chooses who answers a plain message in the Command Bar. Choosing starts no session. */
@customElement('lead-mode-popover')
export class LeadModePopover extends LitElement {
  @property({ attribute: false }) sessions: LeadSessions = new Map();
  @state() private picking = false;
  @state() private saving = false;
  @state() private error = '';
  private readonly mode = new LeadModeController(this);

  static styles = [
    frontDoorStyles,
    popoverStyles,
    css`
      .choices {
        display: grid;
        gap: 6px;
      }
      .choice {
        display: grid;
        gap: 2px;
        width: 100%;
        padding: 8px 10px;
        border: 1px solid ${unsafeCSS(colors.bgCardHover)};
        border-radius: ${unsafeCSS(radii.md)};
        background: ${unsafeCSS(colors.bgCard)};
        text-align: start;
      }
      .choice:hover:not(:disabled) {
        border-color: ${unsafeCSS(colors.accent)};
      }
      .choice[aria-checked='true'],
      .session[aria-pressed='true'] {
        border-color: ${unsafeCSS(colors.accent)};
        background: color-mix(
          in srgb,
          ${unsafeCSS(colors.accent)} 18%,
          ${unsafeCSS(colors.bgSurface)}
        );
      }
      .sessions {
        display: grid;
        gap: 4px;
        max-height: 240px;
        overflow-y: auto;
        padding-left: 12px;
      }
      .session {
        display: flex;
        align-items: center;
        gap: 8px;
        justify-content: flex-start;
        text-align: start;
        white-space: normal;
        overflow-wrap: anywhere;
      }
    `,
  ];

  private async choose(lead: LeadMode): Promise<void> {
    this.saving = true;
    this.error = '';
    try {
      await this.mode.save(lead);
      if (lead.mode !== 'pinned') this.picking = false;
    } catch (error) {
      this.error = `Lead Mode was not saved: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      this.saving = false;
    }
  }

  private renderChoice(mode: LeadMode['mode'], title: string, detail: string, act: () => void) {
    const { lead } = this.mode;
    const current = this.picking ? mode === 'pinned' : lead.mode === mode;
    return html`<button
      type="button"
      class="choice"
      role="radio"
      aria-checked=${String(current)}
      data-testid=${`lead-mode-${mode}`}
      ?disabled=${this.saving}
      @click=${act}
    >
      <strong>${title}</strong><span class="muted">${detail}</span>
    </button>`;
  }

  private renderSession(session: NativeSessionInfo) {
    const { lead } = this.mode;
    const pinned =
      lead.mode === 'pinned' &&
      lead.sessionId === session.id &&
      lead.executionNodeId === session.executionNodeId;
    return html`<button
      type="button"
      class="btn session"
      data-testid="lead-mode-session"
      data-session-id=${session.id}
      aria-pressed=${String(pinned)}
      ?disabled=${this.saving}
      @click=${() => void this.choose(pinnedLead(session))}
    >
      <span class="grow">${leadSessionLabel(session)}</span>
      <span class="muted">${session.runner} · ${session.state}</span>
    </button>`;
  }

  private renderSessions() {
    const { lead } = this.mode;
    if (!this.picking && lead.mode !== 'pinned') return nothing;
    const candidates = leadCandidates(this.sessions);
    const missing =
      lead.mode === 'pinned' &&
      (leadEnded(lead, this.sessions) ||
        (this.sessions.size > 0 && !findLead(lead, this.sessions)));
    return html`${missing
        ? html`<div class="error" role="status">
            ${lead.label ?? 'The pinned chat'} is not running. Choose another.
          </div>`
        : nothing}
      <div class="sessions" role="group" aria-label="Chats that can lead">
        ${candidates.length
          ? candidates.map((session) => this.renderSession(session))
          : html`<span class="muted">No open chat to pin. Start one, then pin it here.</span>`}
      </div>`;
  }

  override render() {
    const { lead } = this.mode;
    return html`<div
      class="popover"
      role="dialog"
      aria-label="Lead Mode"
      tabindex="-1"
      data-testid="lead-mode-popover"
    >
      <div class="popover-head">
        <h2>Lead Mode</h2>
        <span class="grow muted">Who answers the Command Bar</span>
        <button
          type="button"
          class="btn quiet"
          data-layer-close
          @click=${() => this.dispatchEvent(new CustomEvent('close'))}
        >
          Close
        </button>
      </div>
      <div class="choices" role="radiogroup" aria-label="Lead Mode">
        ${this.renderChoice(
          'copilot',
          'Built-in Co-Pilot · Lazy',
          '$0 while idle. It wakes on your first message.',
          () => void this.choose({ mode: 'copilot' }),
        )}
        ${this.renderChoice(
          'pinned',
          'Pinned Session',
          lead.mode === 'pinned'
            ? (lead.label ?? 'One of your open chats')
            : 'Send messages to a chat you already run.',
          () => {
            this.picking = true;
          },
        )}
        ${this.renderSessions()}
        ${this.renderChoice(
          'off',
          'Off',
          'No lead. A message opens the New Chat launcher.',
          () => void this.choose({ mode: 'off' }),
        )}
      </div>
      ${this.error ? html`<div class="error" role="alert">${this.error}</div>` : nothing}
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'lead-mode-popover': LeadModePopover;
  }
}
