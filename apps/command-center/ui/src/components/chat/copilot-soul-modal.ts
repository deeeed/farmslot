import { html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type CopilotSoulGetResult,
  type CopilotSoulSetResult,
  MAX_COPILOT_SOUL_BYTES,
  Methods,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { colors, fonts, radii, shadows, spacing } from '../../styles/theme-tokens.js';
import { readFailureText, ResourceQueryController } from '../shared/resource-query-controller.js';

import {
  copilotSoulQuery,
  utf8ByteLength,
  validateCopilotSoulDraft,
} from './chat-panel-runtime-model.js';

@customElement('copilot-soul-modal')
export class CopilotSoulModal extends LitElement {
  @property({ type: Boolean }) open = false;
  @property({ type: Boolean }) copilotActive = false;

  @state() private draft = '';
  @state() private dirty = false;
  @state() private saving = false;
  @state() private error = '';
  @state() private notice = '';
  @state() private warning = '';
  @state() private restartHint = false;
  @state() private loaded?: CopilotSoulGetResult;
  private previousFocus: HTMLElement | null = null;

  private readonly soulQuery = new ResourceQueryController<CopilotSoulGetResult>(this, (state) => {
    const data = state.data;
    if (!data) {
      this.loaded = undefined;
      this.draft = '';
      this.dirty = false;
      this.notice = '';
      this.warning = '';
      this.restartHint = false;
      return;
    }
    this.loaded = data;
    if (!this.dirty && !this.saving) {
      this.draft = data.content;
    }
  });

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener('keydown', this.onWindowKeydown);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener('keydown', this.onWindowKeydown);
    this.restoreFocus();
  }

  protected override willUpdate(changed: PropertyValues): void {
    super.willUpdate(changed);
    if (changed.has('open')) {
      const wasOpen = Boolean(changed.get('open'));
      if (this.open) {
        if (!wasOpen) {
          this.previousFocus =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }
        this.dirty = false;
        this.error = '';
        this.notice = '';
        this.warning = '';
        this.restartHint = false;
        if (this.loaded) this.draft = this.loaded.content;
      } else if (wasOpen) {
        this.restoreFocus();
      }
      this.soulQuery.setQuery(copilotSoulQuery(this.open));
    }
  }

  protected override updated(changed: PropertyValues): void {
    super.updated(changed);
    if (changed.has('open') && this.open) {
      this.focusInitialElement();
    }
  }

  private focusableElements(): HTMLElement[] {
    const dialog = this.querySelector<HTMLElement>('.csm-dialog');
    if (!dialog) return [];
    return [
      ...dialog.querySelectorAll<HTMLElement>(
        'textarea:not(:disabled), button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])',
      ),
    ];
  }

  private focusInitialElement(): void {
    const editor = this.querySelector<HTMLTextAreaElement>('.csm-editor:not(:disabled)');
    const closeBtn = this.querySelector<HTMLButtonElement>('[data-testid="copilot-soul-close"]');
    (editor ?? closeBtn ?? this.focusableElements()[0])?.focus();
  }

  private restoreFocus(): void {
    const target = this.previousFocus;
    this.previousFocus = null;
    if (target?.isConnected) target.focus();
  }

  private readonly onWindowKeydown = (event: KeyboardEvent) => {
    if (!this.open) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      this.close();
      return;
    }
    if (event.key === 'Tab') {
      const focusable = this.focusableElements();
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const inside = Boolean(active && this.querySelector('.csm-dialog')?.contains(active));
      if (event.shiftKey) {
        if (!inside || active === first) {
          event.preventDefault();
          last.focus();
        }
      } else if (!inside || active === last) {
        event.preventDefault();
        first.focus();
      }
    }
  };

  private close(): void {
    this.restoreFocus();
    this.dispatchEvent(new CustomEvent('close', { bubbles: true, composed: true }));
  }

  private onBackdrop(event: MouseEvent): void {
    if (event.target === event.currentTarget) this.close();
  }

  private async save(): Promise<void> {
    const validationError = validateCopilotSoulDraft(this.draft);
    if (validationError) {
      this.error = validationError;
      return;
    }
    this.saving = true;
    this.error = '';
    this.notice = '';
    this.warning = '';
    try {
      const result = await gateway.request<CopilotSoulSetResult>(Methods.COPILOT_SOUL_SET, {
        content: this.draft,
      });
      this.loaded = result;
      this.draft = result.content;
      this.dirty = false;
      this.restartHint = result.restartRecommended;
      if (result.bootstrapRefreshed) {
        this.notice = 'Saved SOUL.md and refreshed bootstrap.md.';
      } else {
        this.warning =
          'Saved SOUL.md, but refreshing bootstrap.md failed. Save again or restart Co-Pilot to regenerate bootstrap.md.';
      }
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.saving = false;
    }
  }

  private async resetToDefault(): Promise<void> {
    this.saving = true;
    this.error = '';
    this.notice = '';
    this.warning = '';
    try {
      const result = await gateway.request<CopilotSoulSetResult>(Methods.COPILOT_SOUL_SET, {
        reset: true,
      });
      this.loaded = result;
      this.draft = result.content;
      this.dirty = false;
      this.restartHint = result.restartRecommended;
      if (result.bootstrapRefreshed) {
        this.notice = 'Restored default SOUL.md and refreshed bootstrap.md.';
      } else {
        this.warning =
          'Restored default SOUL.md, but refreshing bootstrap.md failed. Restart Co-Pilot to regenerate bootstrap.md.';
      }
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.saving = false;
    }
  }

  render() {
    if (!this.open) return nothing;
    const bytes = utf8ByteLength(this.draft);
    const overLimit = bytes > MAX_COPILOT_SOUL_BYTES;
    const loading = !this.loaded && this.soulQuery.state.status === 'loading';
    const authorizedReady = this.soulQuery.ready && this.soulQuery.actable && Boolean(this.loaded);
    const queryError = readFailureText(this.soulQuery);
    const canSave =
      authorizedReady && !this.saving && !overLimit && Boolean(this.draft.trim()) && this.dirty;
    const canReset = authorizedReady && !this.saving && Boolean(this.loaded?.isCustom);

    return html`<style>
        copilot-soul-modal .csm-backdrop {
          position: fixed;
          inset: 0;
          z-index: 90;
          background: rgba(8, 8, 18, 0.72);
          display: flex;
          align-items: center;
          justify-content: center;
          padding: ${spacing.lg};
        }
        copilot-soul-modal .csm-dialog {
          width: min(760px, 100%);
          max-height: min(86vh, 780px);
          display: flex;
          flex-direction: column;
          background: ${colors.bgSurface};
          color: ${colors.textPrimary};
          border: 1px solid #323252;
          border-radius: ${radii.lg};
          box-shadow: ${shadows.elevated};
          font-family: ${fonts.mono};
          font-size: ${fonts.sizeSm};
          overflow: hidden;
        }
        copilot-soul-modal .csm-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          padding: 12px 16px;
          border-bottom: 1px solid #262640;
          background: ${colors.bgCard};
        }
        copilot-soul-modal .csm-title-group {
          display: flex;
          align-items: center;
          gap: 8px;
          flex-wrap: wrap;
        }
        copilot-soul-modal .csm-title {
          margin: 0;
          font-size: 13px;
          font-weight: 700;
        }
        copilot-soul-modal .csm-badge {
          padding: 2px 8px;
          border-radius: 999px;
          font-size: 11px;
          font-weight: 600;
          border: 1px solid #35355a;
          color: ${colors.textSecondary};
          background: ${colors.bgBase};
        }
        copilot-soul-modal .csm-badge--custom {
          border-color: ${colors.accent};
          color: ${colors.accentHover};
          background: rgba(99, 102, 241, 0.16);
        }
        copilot-soul-modal .csm-body {
          display: flex;
          flex-direction: column;
          gap: 10px;
          padding: 14px 16px;
          min-height: 0;
          flex: 1;
        }
        copilot-soul-modal .csm-meta {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          flex-wrap: wrap;
          font-size: 11px;
          color: ${colors.textSecondary};
        }
        copilot-soul-modal .csm-path {
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          max-width: 100%;
        }
        copilot-soul-modal .csm-bytes--over {
          color: #fca5a5;
          font-weight: 600;
        }
        copilot-soul-modal .csm-editor {
          width: 100%;
          min-height: 320px;
          flex: 1;
          resize: vertical;
          box-sizing: border-box;
          padding: 12px;
          border-radius: ${radii.md};
          border: 1px solid #323252;
          background: ${colors.bgInput};
          color: ${colors.textPrimary};
          font-family: ${fonts.mono};
          font-size: 12px;
          line-height: 1.5;
        }
        copilot-soul-modal .csm-editor:focus {
          outline: 2px solid ${colors.accentHover};
          outline-offset: 1px;
        }
        copilot-soul-modal .csm-banner {
          padding: 8px 10px;
          border-radius: ${radii.md};
          font-size: 12px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          flex-wrap: wrap;
        }
        copilot-soul-modal .csm-banner--error {
          border: 1px solid rgba(255, 68, 68, 0.45);
          background: rgba(255, 68, 68, 0.12);
          color: #fca5a5;
        }
        copilot-soul-modal .csm-banner--notice {
          border: 1px solid rgba(99, 102, 241, 0.45);
          background: rgba(99, 102, 241, 0.14);
          color: ${colors.textPrimary};
        }
        copilot-soul-modal .csm-banner--warning {
          border: 1px solid rgba(245, 158, 11, 0.5);
          background: rgba(245, 158, 11, 0.12);
          color: #f6c453;
        }
        copilot-soul-modal .csm-footer {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          flex-wrap: wrap;
          padding: 12px 16px;
          border-top: 1px solid #262640;
          background: ${colors.bgCard};
        }
        copilot-soul-modal .csm-footer-actions {
          display: flex;
          align-items: center;
          gap: 8px;
        }
      </style>
      <div
        class="csm-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label="Co-Pilot Soul (SOUL.md)"
        data-testid="copilot-soul-modal"
        @click=${(event: MouseEvent) => this.onBackdrop(event)}
      >
        <div class="csm-dialog">
          <div class="csm-header">
            <div class="csm-title-group">
              <h3 class="csm-title">Co-Pilot Soul (SOUL.md)</h3>
              <span
                class="csm-badge ${this.loaded?.isCustom ? 'csm-badge--custom' : ''}"
                data-testid="copilot-soul-status"
              >
                ${this.loaded?.isCustom ? 'Custom' : 'Default'}
              </span>
            </div>
            <button type="button" data-testid="copilot-soul-close" @click=${() => this.close()}>
              Close
            </button>
          </div>
          <div class="csm-body">
            <div class="csm-meta">
              <span class="csm-path" title=${this.loaded?.path ?? ''}>
                ${this.loaded?.path ?? 'Loading SOUL.md…'}
              </span>
              <span class=${overLimit ? 'csm-bytes--over' : ''}>
                ${bytes.toLocaleString()} / ${MAX_COPILOT_SOUL_BYTES.toLocaleString()} bytes
              </span>
            </div>
            <textarea
              class="csm-editor"
              data-testid="copilot-soul-editor"
              spellcheck="false"
              ?disabled=${loading || this.saving}
              .value=${this.draft}
              @input=${(event: Event) => {
                this.draft = (event.target as HTMLTextAreaElement).value;
                this.dirty = true;
                this.error = '';
              }}
            ></textarea>
            ${this.error || queryError
              ? html`<div class="csm-banner csm-banner--error" role="alert">
                  <span>${this.error || queryError}</span>
                </div>`
              : nothing}
            ${this.warning
              ? html`<div class="csm-banner csm-banner--warning" role="status">
                  <span>${this.warning}</span>
                </div>`
              : nothing}
            ${this.notice
              ? html`<div class="csm-banner csm-banner--notice" role="status">
                  <span>
                    ${this.notice}
                    ${this.restartHint && this.copilotActive
                      ? ' Restart Co-Pilot to apply the updated soul immediately.'
                      : this.restartHint
                        ? ' It will apply the next time Co-Pilot starts.'
                        : ''}
                  </span>
                </div>`
              : nothing}
          </div>
          <div class="csm-footer">
            <button
              type="button"
              data-testid="copilot-soul-reset"
              ?disabled=${!canReset}
              @click=${() => void this.resetToDefault()}
            >
              Reset to Default
            </button>
            <div class="csm-footer-actions">
              <button
                type="button"
                data-testid="copilot-soul-cancel"
                ?disabled=${this.saving}
                @click=${() => this.close()}
              >
                Cancel
              </button>
              <button
                type="button"
                class="copilot-btn--primary"
                data-testid="copilot-soul-save"
                ?disabled=${!canSave}
                @click=${() => void this.save()}
              >
                ${this.saving ? 'Saving…' : 'Save SOUL.md'}
              </button>
            </div>
          </div>
        </div>
      </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'copilot-soul-modal': CopilotSoulModal;
  }
}
