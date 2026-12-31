import { html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type CopilotMemoryGetResult,
  type CopilotMemorySetResult,
  type CopilotSoulGetResult,
  type CopilotSoulSetResult,
  MAX_COPILOT_MEMORY_BYTES,
  MAX_COPILOT_SOUL_BYTES,
  Methods,
} from '@farmslot/protocol';

import '../shared/voice-field.js';

import { gateway } from '../../gateway-client.js';
import { readFailureText, ResourceQueryController } from '../shared/resource-query-controller.js';

import {
  copilotMemoryBudgetPercent,
  copilotMemoryBudgetTone,
  copilotMemoryQuery,
  copilotSoulQuery,
  utf8ByteLength,
  validateCopilotMemoryDraft,
  validateCopilotSoulDraft,
} from './chat-panel-runtime-model.js';
import { renderCopilotSoulModalStyles } from './copilot-soul-modal-styles.js';

type CopilotPersonaTab = 'soul' | 'memory';

@customElement('copilot-soul-modal')
export class CopilotSoulModal extends LitElement {
  @property({ type: Boolean }) open = false;
  @property({ type: Boolean }) copilotActive = false;

  @state() private activeTab: CopilotPersonaTab = 'soul';

  @state() private draft = '';
  @state() private dirty = false;
  @state() private saving = false;
  @state() private error = '';
  @state() private notice = '';
  @state() private warning = '';
  @state() private restartHint = false;
  @state() private loaded?: CopilotSoulGetResult;

  @state() private memoryDraft = '';
  @state() private memoryDirty = false;
  @state() private memorySaving = false;
  @state() private memoryError = '';
  @state() private memoryNotice = '';
  @state() private memoryWarning = '';
  @state() private memoryRestartHint = false;
  @state() private loadedMemory?: CopilotMemoryGetResult;
  /** Persona editor (display name, pinned skills) loads with the first open dialog. */
  @state() private personaReady = false;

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

  private readonly memoryQuery = new ResourceQueryController<CopilotMemoryGetResult>(
    this,
    (state) => {
      const data = state.data;
      if (!data) {
        this.loadedMemory = undefined;
        this.memoryDraft = '';
        this.memoryDirty = false;
        this.memoryNotice = '';
        this.memoryWarning = '';
        this.memoryRestartHint = false;
        return;
      }
      this.loadedMemory = data;
      if (!this.memoryDirty && !this.memorySaving) {
        this.memoryDraft = data.content;
      }
    },
  );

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
        if (!this.personaReady)
          void import('./copilot-persona-editor.js').then(() => {
            this.personaReady = true;
          });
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

        this.memoryDirty = false;
        this.memoryError = '';
        this.memoryNotice = '';
        this.memoryWarning = '';
        this.memoryRestartHint = false;
        if (this.loadedMemory) this.memoryDraft = this.loadedMemory.content;
      } else if (wasOpen) {
        this.restoreFocus();
      }
      this.soulQuery.setQuery(copilotSoulQuery(this.open));
      this.memoryQuery.setQuery(copilotMemoryQuery(this.open));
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

  private async saveSoul(): Promise<void> {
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
        this.notice = 'Saved custom SOUL.md layer and refreshed bootstrap.md.';
      } else {
        this.warning =
          'Saved custom SOUL.md layer, but refreshing bootstrap.md failed. Save again or restart Co-Pilot to regenerate bootstrap.md.';
      }
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.saving = false;
    }
  }

  private async clearCustomSoul(): Promise<void> {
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
        this.notice = 'Cleared custom SOUL.md layer; only the bundled playbook applies.';
      } else {
        this.warning =
          'Cleared custom SOUL.md layer, but refreshing bootstrap.md failed. Restart Co-Pilot to regenerate bootstrap.md.';
      }
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.saving = false;
    }
  }

  private async toggleMemoryEnabled(): Promise<void> {
    if (!this.loadedMemory) return;
    const nextEnabled = !this.loadedMemory.enabled;
    this.memorySaving = true;
    this.memoryError = '';
    this.memoryNotice = '';
    this.memoryWarning = '';
    try {
      const result = await gateway.request<CopilotMemorySetResult>(Methods.COPILOT_MEMORY_SET, {
        enabled: nextEnabled,
      });
      this.loadedMemory = result;
      if (!this.memoryDirty) {
        this.memoryDraft = result.content;
      }
      this.memoryRestartHint = result.restartRecommended;
      const stateLabel = result.enabled ? 'Enabled' : 'Disabled';
      if (result.bootstrapRefreshed) {
        this.memoryNotice = `${stateLabel} opt-in Co-Pilot Memory and refreshed bootstrap.md.`;
      } else {
        this.memoryWarning = `${stateLabel} opt-in Co-Pilot Memory, but refreshing bootstrap.md failed. Save again or restart Co-Pilot to regenerate bootstrap.md.`;
      }
    } catch (error) {
      this.memoryError = error instanceof Error ? error.message : String(error);
    } finally {
      this.memorySaving = false;
    }
  }

  private async saveMemory(): Promise<void> {
    const validationError = validateCopilotMemoryDraft(this.memoryDraft);
    if (validationError) {
      this.memoryError = validationError;
      return;
    }
    this.memorySaving = true;
    this.memoryError = '';
    this.memoryNotice = '';
    this.memoryWarning = '';
    try {
      const result = await gateway.request<CopilotMemorySetResult>(Methods.COPILOT_MEMORY_SET, {
        content: this.memoryDraft,
      });
      this.loadedMemory = result;
      this.memoryDraft = result.content;
      this.memoryDirty = false;
      this.memoryRestartHint = result.restartRecommended;
      if (result.bootstrapRefreshed) {
        this.memoryNotice = 'Saved MEMORY.md and refreshed bootstrap.md.';
      } else {
        this.memoryWarning =
          'Saved MEMORY.md, but refreshing bootstrap.md failed. Save again or restart Co-Pilot to regenerate bootstrap.md.';
      }
    } catch (error) {
      this.memoryError = error instanceof Error ? error.message : String(error);
    } finally {
      this.memorySaving = false;
    }
  }

  private async clearMemory(): Promise<void> {
    this.memorySaving = true;
    this.memoryError = '';
    this.memoryNotice = '';
    this.memoryWarning = '';
    try {
      const result = await gateway.request<CopilotMemorySetResult>(Methods.COPILOT_MEMORY_SET, {
        content: '',
      });
      this.loadedMemory = result;
      this.memoryDraft = result.content;
      this.memoryDirty = false;
      this.memoryRestartHint = result.restartRecommended;
      if (result.bootstrapRefreshed) {
        this.memoryNotice = 'Cleared MEMORY.md and refreshed bootstrap.md.';
      } else {
        this.memoryWarning =
          'Cleared MEMORY.md, but refreshing bootstrap.md failed. Restart Co-Pilot to regenerate bootstrap.md.';
      }
    } catch (error) {
      this.memoryError = error instanceof Error ? error.message : String(error);
    } finally {
      this.memorySaving = false;
    }
  }

  private renderSoulBody() {
    const bytes = utf8ByteLength(this.draft);
    const overLimit = bytes > MAX_COPILOT_SOUL_BYTES;
    const loading = !this.loaded && this.soulQuery.state.status === 'loading';
    const queryError = readFailureText(this.soulQuery);

    return html`<div class="csm-body" role="tabpanel" aria-label="SOUL.md editor">
      ${this.personaReady ? html`<copilot-persona-editor></copilot-persona-editor>` : nothing}
      <details class="csm-bundled" data-testid="copilot-soul-bundled">
        <summary>Bundled Playbook (read-only, always applied)</summary>
        <pre>${this.loaded?.defaultContent ?? ''}</pre>
      </details>
      <div class="csm-meta">
        <span class="csm-layer-label">Custom Operating Procedures</span>
        <span class="csm-path" title=${this.loaded?.path ?? ''}>
          ${this.loaded?.path ?? 'Loading SOUL.md…'}
        </span>
        <span class=${overLimit ? 'csm-bytes--over' : ''}>
          ${bytes.toLocaleString()} / ${MAX_COPILOT_SOUL_BYTES.toLocaleString()} bytes
        </span>
      </div>
      <voice-field .subject=${'soul'} ?disabled=${loading || this.saving}>
        <textarea
          class="csm-editor"
          data-testid="copilot-soul-editor"
          aria-label="Custom Operating Procedures (SOUL.md)"
          placeholder="Optional. Layered on top of the bundled playbook; override or specialize defaults where you say so."
          spellcheck="false"
          ?disabled=${loading || this.saving}
          .value=${this.draft}
          @input=${(event: Event) => {
            this.draft = (event.target as HTMLTextAreaElement).value;
            this.dirty = true;
            this.error = '';
          }}
        ></textarea>
      </voice-field>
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
    </div>`;
  }

  private renderSoulFooter() {
    const bytes = utf8ByteLength(this.draft);
    const overLimit = bytes > MAX_COPILOT_SOUL_BYTES;
    const authorizedReady = this.soulQuery.ready && this.soulQuery.actable && Boolean(this.loaded);
    const canSave =
      authorizedReady && !this.saving && !overLimit && Boolean(this.draft.trim()) && this.dirty;
    const canReset = authorizedReady && !this.saving && Boolean(this.loaded?.isCustom);

    return html`<div class="csm-footer">
      <button
        type="button"
        data-testid="copilot-soul-reset"
        ?disabled=${!canReset}
        @click=${() => void this.clearCustomSoul()}
      >
        Clear Custom Layer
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
          @click=${() => void this.saveSoul()}
        >
          ${this.saving ? 'Saving…' : 'Save SOUL.md'}
        </button>
      </div>
    </div>`;
  }

  private renderMemoryBody() {
    const bytes = utf8ByteLength(this.memoryDraft);
    const budgetPercent = copilotMemoryBudgetPercent(bytes);
    const budgetTone = copilotMemoryBudgetTone(bytes);
    const overLimit = budgetTone === 'over';
    const loading = !this.loadedMemory && this.memoryQuery.state.status === 'loading';
    const authorizedReady =
      this.memoryQuery.ready && this.memoryQuery.actable && Boolean(this.loadedMemory);
    const enabled = Boolean(this.loadedMemory?.enabled);
    const queryError = readFailureText(this.memoryQuery);

    return html`<div class="csm-body" role="tabpanel" aria-label="MEMORY.md editor">
      <div class="csm-memory-toggle-row">
        <div class="csm-memory-toggle-copy">
          <strong>Opt-in Memory</strong>
          <span>
            Off by default. When On, curated notes (max 16 KB, secrets rejected) are injected into
            <code>bootstrap.md</code>.
          </span>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked=${String(enabled)}
          class="csm-toggle ${enabled ? 'csm-toggle--on' : ''}"
          data-testid="copilot-memory-toggle"
          ?disabled=${!authorizedReady || this.memorySaving}
          @click=${() => void this.toggleMemoryEnabled()}
        >
          ${enabled ? 'On' : 'Off'}
        </button>
      </div>

      <div class="csm-meta">
        <span class="csm-path" title=${this.loadedMemory?.path ?? ''}>
          ${this.loadedMemory?.path ?? 'Loading MEMORY.md…'}
        </span>
        <span class=${overLimit ? 'csm-bytes--over' : ''} data-testid="copilot-memory-byte-count">
          ${bytes.toLocaleString()} / ${MAX_COPILOT_MEMORY_BYTES.toLocaleString()} bytes
        </span>
      </div>
      <div
        class="csm-budget-track"
        role="progressbar"
        aria-label="MEMORY.md size budget"
        aria-valuemin="0"
        aria-valuemax=${MAX_COPILOT_MEMORY_BYTES}
        aria-valuenow=${bytes}
        data-testid="copilot-memory-budget-bar"
      >
        <div
          class="csm-budget-fill csm-budget-fill--${budgetTone}"
          style="width: ${budgetPercent}%"
        ></div>
      </div>

      <voice-field .subject=${'memory'} ?disabled=${loading || this.memorySaving}>
        <textarea
          class="csm-editor"
          data-testid="copilot-memory-editor"
          spellcheck="false"
          placeholder="## Preferences&#10;- Prefer concise bullet summaries with run IDs.&#10;- Never save secrets or transient run statuses."
          ?disabled=${loading || this.memorySaving}
          .value=${this.memoryDraft}
          @input=${(event: Event) => {
            this.memoryDraft = (event.target as HTMLTextAreaElement).value;
            this.memoryDirty = true;
            this.memoryError = '';
          }}
        ></textarea>
      </voice-field>
      ${this.memoryError || queryError
        ? html`<div class="csm-banner csm-banner--error" role="alert">
            <span>${this.memoryError || queryError}</span>
          </div>`
        : nothing}
      ${this.memoryWarning
        ? html`<div class="csm-banner csm-banner--warning" role="status">
            <span>${this.memoryWarning}</span>
          </div>`
        : nothing}
      ${this.memoryNotice
        ? html`<div class="csm-banner csm-banner--notice" role="status">
            <span>
              ${this.memoryNotice}
              ${this.memoryRestartHint && this.copilotActive
                ? ' Restart Co-Pilot to apply the updated memory immediately.'
                : this.memoryRestartHint
                  ? ' It will apply the next time Co-Pilot starts.'
                  : ''}
            </span>
          </div>`
        : nothing}
    </div>`;
  }

  private renderMemoryFooter() {
    const bytes = utf8ByteLength(this.memoryDraft);
    const overLimit = bytes > MAX_COPILOT_MEMORY_BYTES;
    const authorizedReady =
      this.memoryQuery.ready && this.memoryQuery.actable && Boolean(this.loadedMemory);
    const canSave = authorizedReady && !this.memorySaving && !overLimit && this.memoryDirty;
    const canClear =
      authorizedReady &&
      !this.memorySaving &&
      (Boolean(this.loadedMemory?.content) || Boolean(this.memoryDraft));

    return html`<div class="csm-footer">
      <button
        type="button"
        data-testid="copilot-memory-clear"
        ?disabled=${!canClear}
        @click=${() => void this.clearMemory()}
      >
        Clear MEMORY.md
      </button>
      <div class="csm-footer-actions">
        <button
          type="button"
          data-testid="copilot-soul-cancel"
          ?disabled=${this.memorySaving}
          @click=${() => this.close()}
        >
          Cancel
        </button>
        <button
          type="button"
          class="copilot-btn--primary"
          data-testid="copilot-memory-save"
          ?disabled=${!canSave}
          @click=${() => void this.saveMemory()}
        >
          ${this.memorySaving ? 'Saving…' : 'Save MEMORY.md'}
        </button>
      </div>
    </div>`;
  }

  render() {
    if (!this.open) return nothing;
    const memoryEnabled = Boolean(this.loadedMemory?.enabled);

    return html`${renderCopilotSoulModalStyles()}
      <div
        class="csm-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label="Co-Pilot Soul & Memory"
        data-testid="copilot-soul-modal"
        @click=${(event: MouseEvent) => this.onBackdrop(event)}
      >
        <div class="csm-dialog">
          <div class="csm-header">
            <div class="csm-tabs" role="tablist" aria-label="Co-Pilot Soul and Memory">
              <button
                type="button"
                role="tab"
                aria-selected=${String(this.activeTab === 'soul')}
                class="csm-tab ${this.activeTab === 'soul' ? 'csm-tab--active' : ''}"
                data-testid="copilot-tab-soul"
                @click=${() => {
                  this.activeTab = 'soul';
                }}
              >
                Soul (SOUL.md)
                <span
                  class="csm-badge ${this.loaded?.isCustom ? 'csm-badge--custom' : ''}"
                  data-testid="copilot-soul-status"
                >
                  ${this.loaded?.isCustom ? 'Custom' : 'Bundled'}
                </span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected=${String(this.activeTab === 'memory')}
                class="csm-tab ${this.activeTab === 'memory' ? 'csm-tab--active' : ''}"
                data-testid="copilot-tab-memory"
                @click=${() => {
                  this.activeTab = 'memory';
                }}
              >
                Memory (MEMORY.md)
                <span
                  class="csm-badge ${memoryEnabled ? 'csm-badge--custom' : ''}"
                  data-testid="copilot-memory-status"
                >
                  ${memoryEnabled ? 'On' : 'Off'}
                </span>
              </button>
            </div>
            <button type="button" data-testid="copilot-soul-close" @click=${() => this.close()}>
              Close
            </button>
          </div>
          ${this.activeTab === 'soul' ? this.renderSoulBody() : this.renderMemoryBody()}
          ${this.activeTab === 'soul' ? this.renderSoulFooter() : this.renderMemoryFooter()}
        </div>
      </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'copilot-soul-modal': CopilotSoulModal;
  }
}
