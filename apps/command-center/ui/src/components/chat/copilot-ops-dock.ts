import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

import type {
  CopilotOpsDockDecisionItem,
  CopilotOpsDockQuickAction,
  CopilotOpsDockRunItem,
  CopilotOpsDockState,
} from './copilot-ops-dock-model.js';

export type CopilotOpsDockResolveHandler = (decisionId: string, actionId: string) => Promise<void>;

@customElement('copilot-ops-dock')
export class CopilotOpsDock extends LitElement {
  @property({ attribute: false }) dockState: CopilotOpsDockState | null = null;
  @property({ type: Boolean }) canAct = false;
  @property({ attribute: false }) onResolveDecision?: CopilotOpsDockResolveHandler;

  @state() private expanded = false;
  @state() private confirmTarget: { decisionId: string; action: CopilotOpsDockQuickAction } | null =
    null;
  @state() private resolvingId = '';
  @state() private resolveError = '';

  static override styles = css`
    :host {
      display: block;
      border-bottom: 1px solid var(--fs-border, #2a2a3e);
      background: var(--fs-bg-surface, ${unsafeCSS(colors.bgSurface)});
      color: var(--fs-text-primary, ${unsafeCSS(colors.textPrimary)});
      font-size: ${unsafeCSS(fonts.sizeSm)};
    }

    .dock-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: ${unsafeCSS(spacing.md)};
      padding: 6px 16px;
      min-height: 32px;
      flex-wrap: wrap;
    }

    .dock-summary {
      display: flex;
      align-items: center;
      gap: ${unsafeCSS(spacing.md)};
      flex-wrap: wrap;
      min-width: 0;
    }

    .dock-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 9px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid var(--fs-border, #30304a);
      background: var(--fs-bg-card, ${unsafeCSS(colors.bgCard)});
      color: var(--fs-text-secondary, ${unsafeCSS(colors.textSecondary)});
    }

    .dock-pill--attention {
      border-color: rgba(245, 158, 11, 0.5);
      background: rgba(245, 158, 11, 0.14);
      color: ${unsafeCSS(colors.lifecycleBusy)};
    }

    .dock-pill--active {
      border-color: rgba(99, 102, 241, 0.45);
      background: rgba(99, 102, 241, 0.12);
      color: var(--fs-text-primary, ${unsafeCSS(colors.textPrimary)});
    }

    .dock-pill--muted {
      border-color: transparent;
      background: transparent;
      padding-left: 0;
      color: var(--fs-text-muted, ${unsafeCSS(colors.textMuted)});
      font-weight: 500;
    }

    .attention-dot {
      width: 6px;
      height: 6px;
      border-radius: 999px;
      background: ${unsafeCSS(colors.lifecycleBusy)};
      flex: none;
    }

    .dock-toggle {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid var(--fs-border, #30304a);
      background: transparent;
      color: var(--fs-text-secondary, ${unsafeCSS(colors.textSecondary)});
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
    }

    .dock-toggle:hover {
      border-color: var(--fs-accent, ${unsafeCSS(colors.accent)});
      color: var(--fs-text-primary, ${unsafeCSS(colors.textPrimary)});
    }

    .dock-drawer {
      display: grid;
      gap: ${unsafeCSS(spacing.md)};
      padding: 8px 16px 12px;
      border-top: 1px solid var(--fs-border, #24243a);
      max-height: 260px;
      overflow-y: auto;
    }

    .dock-section {
      display: grid;
      gap: 6px;
    }

    .dock-section-title {
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      color: var(--fs-text-muted, ${unsafeCSS(colors.textMuted)});
    }

    .dock-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: ${unsafeCSS(spacing.md)};
      flex-wrap: wrap;
      padding: 6px 10px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid var(--fs-border, #26263d);
      background: var(--fs-bg-card, ${unsafeCSS(colors.bgCard)});
    }

    .dock-row-main {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      min-width: 0;
      flex: 1 1 240px;
    }

    .dock-badge {
      display: inline-flex;
      align-items: center;
      padding: 1px 6px;
      border-radius: ${unsafeCSS(radii.sm)};
      font-size: 10px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      border: 1px solid rgba(99, 102, 241, 0.35);
      background: rgba(99, 102, 241, 0.14);
      color: ${unsafeCSS(colors.accentHover)};
      flex: none;
    }

    .dock-badge--warn {
      border-color: rgba(245, 158, 11, 0.45);
      background: rgba(245, 158, 11, 0.14);
      color: ${unsafeCSS(colors.lifecycleBusy)};
    }

    .dock-badge--ok {
      border-color: rgba(0, 255, 136, 0.32);
      background: rgba(0, 255, 136, 0.1);
      color: ${unsafeCSS(colors.statusOk)};
    }

    .dock-title {
      font-weight: 600;
      color: var(--fs-text-primary, ${unsafeCSS(colors.textPrimary)});
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 360px;
    }

    .dock-meta {
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: 11px;
      color: var(--fs-text-secondary, ${unsafeCSS(colors.textSecondary)});
    }

    .dock-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      flex: none;
    }

    .dock-btn,
    .dock-link,
    .dock-link:visited {
      display: inline-flex;
      align-items: center;
      padding: 3px 8px;
      border-radius: ${unsafeCSS(radii.sm)};
      border: 1px solid var(--fs-border, #343452);
      background: transparent;
      color: var(--fs-text-primary, ${unsafeCSS(colors.textPrimary)});
      font-size: 11px;
      font-weight: 600;
      text-decoration: none;
      cursor: pointer;
    }

    .dock-btn:hover:not(:disabled),
    .dock-link:hover {
      border-color: var(--fs-accent, ${unsafeCSS(colors.accent)});
      color: ${unsafeCSS(colors.accentHover)};
    }

    .dock-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .dock-btn--primary {
      border-color: rgba(99, 102, 241, 0.55);
      background: rgba(99, 102, 241, 0.18);
    }

    .dock-btn--danger {
      border-color: rgba(255, 68, 68, 0.45);
      background: rgba(255, 68, 68, 0.14);
      color: ${unsafeCSS(colors.statusFail)};
    }

    .dock-confirm {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 2px 6px;
      border-radius: ${unsafeCSS(radii.sm)};
      border: 1px solid rgba(245, 158, 11, 0.45);
      background: rgba(245, 158, 11, 0.1);
      font-size: 11px;
    }

    .dock-error {
      color: ${unsafeCSS(colors.statusFail)};
      font-size: 11px;
      padding: 4px 8px;
      border-radius: ${unsafeCSS(radii.sm)};
      border: 1px solid rgba(255, 68, 68, 0.35);
      background: rgba(255, 68, 68, 0.08);
    }

    .dock-overflow,
    .dock-overflow:visited {
      font-size: 11px;
      color: ${unsafeCSS(colors.accentHover)};
      text-decoration: none;
    }

    .dock-overflow:hover {
      text-decoration: underline;
    }

    .dock-empty {
      font-size: 11px;
      color: var(--fs-text-muted, ${unsafeCSS(colors.textMuted)});
    }
  `;

  private dispatchAskCopilot(
    prompt: string,
    options: { runId?: string; stepName?: string; targetKind: 'decision' | 'run' },
  ): void {
    // Always stage dock Ask prompts as unsent drafts so the operator reviews before sending
    // (never auto-submit into a potentially dangerous Co-Pilot session).
    this.dispatchEvent(
      new CustomEvent('copilot-draft-request', {
        detail: {
          prompt,
          ...(options.runId ? { runId: options.runId } : {}),
          ...(options.stepName ? { stepName: options.stepName } : {}),
          sourceSurface: 'copilot-ops-dock',
          targetKind: options.targetKind,
        },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private async confirmResolve(decisionId: string, actionId: string): Promise<void> {
    if (!this.onResolveDecision || this.resolvingId) return;
    this.resolvingId = decisionId;
    this.resolveError = '';
    try {
      await this.onResolveDecision(decisionId, actionId);
      this.confirmTarget = null;
    } catch (error) {
      this.resolveError = error instanceof Error ? error.message : String(error);
    } finally {
      this.resolvingId = '';
    }
  }

  private renderDecisionRow(item: CopilotOpsDockDecisionItem) {
    const confirming =
      this.confirmTarget?.decisionId === item.id ? this.confirmTarget.action : null;
    const busy = this.resolvingId === item.id;
    return html`
      <div class="dock-row" data-testid="copilot-ops-decision-${item.id}">
        <div class="dock-row-main">
          <span class="dock-badge dock-badge--warn">${item.typeLabel}</span>
          <span class="dock-title" title=${item.title}>${item.title}</span>
          ${item.ticketOrPr ? html`<span class="dock-meta">${item.ticketOrPr}</span>` : nothing}
          ${item.slotId ? html`<span class="dock-meta">${item.slotId}</span>` : nothing}
        </div>
        <div class="dock-actions">
          ${confirming
            ? html`<span class="dock-confirm">
                <span>Confirm ${confirming.label}?</span>
                <button
                  type="button"
                  class="dock-btn ${confirming.style === 'danger'
                    ? 'dock-btn--danger'
                    : 'dock-btn--primary'}"
                  data-testid="copilot-ops-confirm-resolve"
                  ?disabled=${!this.canAct || busy}
                  @click=${() => void this.confirmResolve(item.id, confirming.id)}
                >
                  ${busy ? 'Resolving…' : 'Confirm'}
                </button>
                <button
                  type="button"
                  class="dock-btn"
                  ?disabled=${busy}
                  @click=${() => {
                    this.confirmTarget = null;
                  }}
                >
                  Cancel
                </button>
              </span>`
            : item.quickActions.map(
                (action) => html`
                  <button
                    type="button"
                    class="dock-btn ${action.style === 'primary'
                      ? 'dock-btn--primary'
                      : action.style === 'danger'
                        ? 'dock-btn--danger'
                        : ''}"
                    data-testid="copilot-ops-quick-${item.id}-${action.id}"
                    title=${action.description ?? action.label}
                    ?disabled=${!this.canAct ||
                    !this.onResolveDecision ||
                    Boolean(this.resolvingId)}
                    @click=${() => {
                      this.resolveError = '';
                      this.confirmTarget = { decisionId: item.id, action };
                    }}
                  >
                    ${action.label}
                  </button>
                `,
              )}
          <a
            class="dock-link"
            href=${item.inspectHref}
            data-testid="copilot-ops-inspect-${item.id}"
          >
            Inspect
          </a>
          <button
            type="button"
            class="dock-btn"
            data-testid="copilot-ops-ask-decision-${item.id}"
            @click=${() =>
              this.dispatchAskCopilot(item.askPrompt, {
                runId: item.runId,
                targetKind: 'decision',
              })}
          >
            Ask Co-Pilot
          </button>
        </div>
      </div>
    `;
  }

  private renderRunRow(item: CopilotOpsDockRunItem) {
    return html`
      <div class="dock-row" data-testid="copilot-ops-run-${item.id}">
        <div class="dock-row-main">
          <span class="dock-badge ${item.needsAttention ? 'dock-badge--warn' : 'dock-badge--ok'}">
            ${item.statusLabel}
          </span>
          <span class="dock-title" title=${item.ticketOrPr || item.shortId}>
            ${item.ticketOrPr || item.shortId}
          </span>
          <span class="dock-meta">${item.project}</span>
          ${item.slotId ? html`<span class="dock-meta">${item.slotId}</span>` : nothing}
          ${item.activeStep
            ? html`<span class="dock-meta">step: ${item.activeStep}</span>`
            : nothing}
        </div>
        <div class="dock-actions">
          <a class="dock-link" href=${item.runHref} data-testid="copilot-ops-open-run-${item.id}">
            Open Run
          </a>
          <button
            type="button"
            class="dock-btn"
            data-testid="copilot-ops-ask-run-${item.id}"
            @click=${() =>
              this.dispatchAskCopilot(item.askPrompt, {
                runId: item.id,
                stepName: item.activeStep,
                targetKind: 'run',
              })}
          >
            Ask Co-Pilot
          </button>
        </div>
      </div>
    `;
  }

  override render() {
    const dock = this.dockState;
    if (!dock) return nothing;

    return html`
      <div class="dock-bar" data-testid="copilot-ops-dock-bar">
        <div class="dock-summary">
          ${dock.isEmpty
            ? html`<span class="dock-pill dock-pill--muted" data-testid="copilot-ops-summary">
                ${dock.summaryLabel}
              </span>`
            : html`
                ${dock.pendingDecisions.length > 0
                  ? html`<span
                      class="dock-pill dock-pill--attention"
                      data-testid="copilot-ops-attention-pill"
                    >
                      <span class="attention-dot" aria-hidden="true"></span>
                      ${dock.decisionPillLabel}
                    </span>`
                  : nothing}
                <span
                  class="dock-pill ${dock.totalActiveRuns > 0 ? 'dock-pill--active' : ''}"
                  data-testid="copilot-ops-runs-pill"
                >
                  ${dock.runPillLabel}
                </span>
              `}
        </div>
        <button
          type="button"
          class="dock-toggle"
          data-testid="copilot-ops-toggle"
          aria-expanded=${String(this.expanded)}
          @click=${() => {
            this.expanded = !this.expanded;
          }}
        >
          <span>${this.expanded ? 'Hide Ops' : 'Ops Dock'}</span>
          <span aria-hidden="true">${this.expanded ? '▴' : '▾'}</span>
        </button>
      </div>
      ${this.expanded
        ? html`<div class="dock-drawer" data-testid="copilot-ops-drawer">
            ${this.resolveError
              ? html`<div class="dock-error" role="alert">${this.resolveError}</div>`
              : nothing}
            ${dock.isEmpty
              ? html`<div class="dock-empty">
                  ${dock.readState === 'error'
                    ? 'Unable to load active runs or decisions right now.'
                    : dock.readState === 'loading'
                      ? 'Checking active runs and decisions…'
                      : dock.filteredOutDecisionCount + dock.filteredOutRunCount > 0
                        ? `No matching decisions or active runs in the current filter (${dock.filteredOutDecisionCount + dock.filteredOutRunCount} hidden by global filters).`
                        : 'No pending decisions or active runs right now.'}
                </div>`
              : nothing}
            ${dock.pendingDecisions.length > 0
              ? html`<div class="dock-section" aria-label="Pending decisions">
                  <div class="dock-section-title">
                    Pending decisions (${dock.pendingDecisions.length})
                  </div>
                  ${dock.pendingDecisions.map((item) => this.renderDecisionRow(item))}
                </div>`
              : nothing}
            ${dock.activeRuns.length > 0
              ? html`<div class="dock-section" aria-label="Active runs">
                  <div class="dock-section-title">Active runs (${dock.totalActiveRuns})</div>
                  ${dock.activeRuns.map((item) => this.renderRunRow(item))}
                  ${dock.overflowRunCount > 0
                    ? html`<a class="dock-overflow" href="#sessions?kind=run">
                        +${dock.overflowRunCount} more active
                        ${dock.overflowRunCount === 1 ? 'run' : 'runs'} in Runs →
                      </a>`
                    : nothing}
                </div>`
              : nothing}
          </div>`
        : nothing}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'copilot-ops-dock': CopilotOpsDock;
  }
}
