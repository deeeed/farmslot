import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  hasQuickAskCustomizations,
  listAllQuickAskPresets,
  type ListedQuickAskPreset,
  QUICK_ASK_CONTEXTS,
  QUICK_ASK_MAX_CUSTOM_PRESETS,
  QUICK_ASK_MAX_LABEL_LENGTH,
  QUICK_ASK_MAX_PROMPT_LENGTH,
  type QuickAskConfig,
  type QuickAskContext,
} from '@farmslot/protocol';

import { colors, fonts, radii } from '../../styles/theme-tokens.js';
import {
  addQuickAsk,
  getQuickAskConfig,
  getQuickAsksStorageError,
  QUICK_ASKS_CHANGED,
  type QuickAsksChangedDetail,
  removeCustomQuickAsk,
  resetQuickAsks,
  restoreBuiltInQuickAskOverride,
  toggleBuiltInQuickAsk,
  updateQuickAsk,
} from '../../utils/quick-asks.js';
import { buildHash, hashParams, navigateHash, parseHashRoute } from '../../utils/url-state.js';

type QuickAskFilterId =
  | 'all'
  | 'copilot'
  | 'session'
  | 'terminal'
  | 'runs-fleet'
  | 'decisions-prs'
  | 'drops'
  | 'global';

interface QuickAskFilterTab {
  readonly id: QuickAskFilterId;
  readonly label: string;
  readonly contexts: readonly QuickAskContext[] | null;
}

const FILTER_TABS: readonly QuickAskFilterTab[] = [
  { id: 'all', label: 'All', contexts: null },
  { id: 'copilot', label: 'Co-Pilot', contexts: ['copilot'] },
  { id: 'session', label: 'Sessions', contexts: ['session'] },
  { id: 'terminal', label: 'Terminal', contexts: ['terminal'] },
  { id: 'runs-fleet', label: 'Runs & Fleet', contexts: ['run', 'slot', 'fleet'] },
  { id: 'decisions-prs', label: 'Decisions & PRs', contexts: ['decision', 'pr'] },
  { id: 'drops', label: 'Drops', contexts: ['drops'] },
  { id: 'global', label: 'Global', contexts: ['global'] },
];

const FILTER_IDS = new Set<string>(FILTER_TABS.map((tab) => tab.id));

function readFilterFromHash(): QuickAskFilterId {
  const raw = hashParams().get('qaFilter');
  if (raw && FILTER_IDS.has(raw)) {
    return raw as QuickAskFilterId;
  }
  return 'all';
}

const CONTEXT_LABELS: Readonly<Record<QuickAskContext, string>> = {
  copilot: 'Co-Pilot',
  session: 'Sessions',
  terminal: 'Terminal',
  run: 'Run',
  slot: 'Slot',
  decision: 'Decision',
  pr: 'PRs',
  fleet: 'Fleet',
  drops: 'Drops',
  global: 'Global',
};

@customElement('quick-asks-config-section')
export class QuickAsksConfigSection extends LitElement {
  @state() private _config: QuickAskConfig = getQuickAskConfig();
  @state() private _storageError: string | null = getQuickAsksStorageError();
  @state() private _filter: QuickAskFilterId = readFilterFromHash();
  @state() private _adding = false;
  @state() private _newLabel = '';
  @state() private _newPrompt = '';
  @state() private _newContexts: QuickAskContext[] = ['copilot'];
  @state() private _editingId: string | null = null;
  @state() private _editLabel = '';
  @state() private _editPrompt = '';
  @state() private _editContexts: QuickAskContext[] = [];
  @state() private _formError = '';

  protected override createRenderRoot() {
    return this;
  }

  private _onQuickAsksChanged = (event: CustomEvent<QuickAsksChangedDetail>) => {
    this._config = event.detail?.config ?? getQuickAskConfig();
    this._storageError = event.detail?.storageError ?? getQuickAsksStorageError();
  };

  private _onHashChange = () => {
    this._filter = readFilterFromHash();
    this._maybeScrollIntoView();
  };

  private _maybeScrollIntoView() {
    if (hashParams().get('section') === 'quick-asks' && typeof this.scrollIntoView === 'function') {
      this.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  connectedCallback() {
    super.connectedCallback();
    this._config = getQuickAskConfig();
    this._storageError = getQuickAsksStorageError();
    this._filter = readFilterFromHash();
    if (typeof window !== 'undefined') {
      window.addEventListener(QUICK_ASKS_CHANGED, this._onQuickAsksChanged as EventListener);
      window.addEventListener('hashchange', this._onHashChange);
    }
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    if (typeof window !== 'undefined') {
      window.removeEventListener(QUICK_ASKS_CHANGED, this._onQuickAsksChanged as EventListener);
      window.removeEventListener('hashchange', this._onHashChange);
    }
  }

  protected override firstUpdated() {
    this._maybeScrollIntoView();
  }

  private _selectFilter(id: QuickAskFilterId) {
    this._filter = id;
    const { route, params } = parseHashRoute();
    const nextParams = new URLSearchParams(params);
    if (id === 'all') nextParams.delete('qaFilter');
    else nextParams.set('qaFilter', id);
    navigateHash(buildHash(route || 'config/settings', nextParams), 'replace');
  }

  private _filteredPresets(): ListedQuickAskPreset[] {
    const all = listAllQuickAskPresets(this._config);
    const activeTab = FILTER_TABS.find((tab) => tab.id === this._filter);
    if (!activeTab?.contexts) return all;
    const wanted = activeTab.contexts;
    return all.filter((preset) => preset.contexts.some((ctx) => wanted.includes(ctx)));
  }

  private _toggleContextInList(
    list: readonly QuickAskContext[],
    ctx: QuickAskContext,
  ): QuickAskContext[] {
    return list.includes(ctx) ? list.filter((item) => item !== ctx) : [...list, ctx];
  }

  private _startAdd() {
    this._editingId = null;
    this._formError = '';
    this._adding = true;
    this._newLabel = '';
    this._newPrompt = '';
    const activeTab = FILTER_TABS.find((tab) => tab.id === this._filter);
    this._newContexts = activeTab?.contexts?.[0] ? [activeTab.contexts[0]] : ['copilot'];
  }

  private _submitAdd() {
    const label = this._newLabel.trim();
    const prompt = this._newPrompt.trim();
    if (!label || !prompt || this._newContexts.length === 0) {
      this._formError = 'Provide a label, prompt text, and at least one context.';
      return;
    }
    if (this._config.customPresets.length >= QUICK_ASK_MAX_CUSTOM_PRESETS) {
      this._formError = `Maximum of ${QUICK_ASK_MAX_CUSTOM_PRESETS} custom Quick Asks reached. Delete one before adding another.`;
      return;
    }
    this._config = addQuickAsk({
      label,
      prompt,
      contexts: this._newContexts,
    });
    this._storageError = getQuickAsksStorageError();
    if (this._storageError) {
      this._formError = this._storageError;
      return;
    }
    this._adding = false;
    this._newLabel = '';
    this._newPrompt = '';
    this._formError = '';
  }

  private _startEdit(preset: ListedQuickAskPreset) {
    this._adding = false;
    this._formError = '';
    this._editingId = preset.id;
    this._editLabel = preset.label;
    this._editPrompt = preset.prompt;
    this._editContexts = [...preset.contexts];
  }

  private _submitEdit(preset: ListedQuickAskPreset) {
    const label = this._editLabel.trim();
    const prompt = this._editPrompt.trim();
    if (!label || !prompt || this._editContexts.length === 0) {
      this._formError = 'Label, prompt text, and at least one context are required.';
      return;
    }
    this._config = updateQuickAsk(preset.id, {
      label,
      prompt,
      contexts: this._editContexts,
    });
    this._storageError = getQuickAsksStorageError();
    if (this._storageError) {
      this._formError = this._storageError;
      return;
    }
    this._editingId = null;
    this._formError = '';
  }

  private _confirmDelete(preset: ListedQuickAskPreset) {
    if (
      typeof window !== 'undefined' &&
      typeof window.confirm === 'function' &&
      !window.confirm(`Delete custom Quick Ask "${preset.label}"?`)
    ) {
      return;
    }
    this._config = removeCustomQuickAsk(preset.id);
    this._storageError = getQuickAsksStorageError();
  }

  private _confirmReset() {
    if (
      typeof window !== 'undefined' &&
      typeof window.confirm === 'function' &&
      !window.confirm('Restore all built-in Quick Asks and remove custom presets in this browser?')
    ) {
      return;
    }
    this._config = resetQuickAsks();
    this._storageError = getQuickAsksStorageError();
    this._editingId = null;
    this._adding = false;
    this._formError = '';
  }

  private _renderContextSelector(
    selected: readonly QuickAskContext[],
    onToggle: (ctx: QuickAskContext) => void,
    testIdPrefix: string,
  ) {
    return html`
      <div class="qa-ctx-grid" role="group" aria-label="Quick Ask contexts">
        ${QUICK_ASK_CONTEXTS.map((ctx) => {
          const active = selected.includes(ctx);
          return html`
            <button
              type="button"
              class="qa-ctx-chip ${active ? 'active' : ''}"
              data-testid=${`${testIdPrefix}-${ctx}`}
              aria-pressed=${active ? 'true' : 'false'}
              @click=${() => onToggle(ctx)}
            >
              ${CONTEXT_LABELS[ctx]}
            </button>
          `;
        })}
      </div>
    `;
  }

  private _renderStyles() {
    return html`
      <style>
        quick-asks-config-section {
          display: block;
        }
        quick-asks-config-section .qa-header-actions {
          display: inline-flex;
          align-items: center;
          gap: 8px;
        }
        quick-asks-config-section .qa-add-btn {
          font-family: ${fonts.mono};
          font-size: ${fonts.sizeXs};
          font-weight: 600;
          padding: 4px 10px;
          border-radius: ${radii.sm};
          border: 1px solid ${colors.accent}77;
          background: ${colors.accent}1f;
          color: ${colors.accentHover};
          cursor: pointer;
        }
        quick-asks-config-section .qa-add-btn:hover {
          background: ${colors.accent}33;
          color: ${colors.textPrimary};
        }
        quick-asks-config-section .qa-filter-row {
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
          margin-bottom: 12px;
        }
        quick-asks-config-section .qa-filter-pill {
          font-family: ${fonts.mono};
          font-size: 11px;
          font-weight: 600;
          padding: 4px 10px;
          border-radius: 999px;
          border: 1px solid rgba(255, 255, 255, 0.12);
          background: ${colors.bgSurface};
          color: ${colors.textSecondary};
          cursor: pointer;
        }
        quick-asks-config-section .qa-filter-pill.active {
          border-color: ${colors.accent};
          background: ${colors.accent}22;
          color: ${colors.textPrimary};
        }
        quick-asks-config-section .qa-form {
          display: flex;
          flex-direction: column;
          gap: 10px;
          padding: 12px;
          border-radius: ${radii.md};
          border: 1px solid ${colors.accent}55;
          background: ${colors.bgBase};
          margin-bottom: 12px;
        }
        quick-asks-config-section .qa-field {
          display: flex;
          flex-direction: column;
          gap: 4px;
          font-size: ${fonts.sizeXs};
          color: ${colors.textSecondary};
        }
        quick-asks-config-section .qa-input,
        quick-asks-config-section .qa-textarea {
          font-family: ${fonts.mono};
          font-size: ${fonts.sizeXs};
          color: ${colors.textPrimary};
          background: ${colors.bgCard};
          border: 1px solid rgba(255, 255, 255, 0.12);
          border-radius: ${radii.sm};
          padding: 7px 9px;
          width: 100%;
          box-sizing: border-box;
        }
        quick-asks-config-section .qa-textarea {
          resize: vertical;
          min-height: 60px;
        }
        quick-asks-config-section .qa-ctx-grid {
          display: flex;
          flex-wrap: wrap;
          gap: 5px;
        }
        quick-asks-config-section .qa-ctx-chip {
          font-family: ${fonts.mono};
          font-size: 10px;
          font-weight: 600;
          padding: 3px 8px;
          border-radius: 999px;
          border: 1px solid rgba(255, 255, 255, 0.12);
          background: ${colors.bgCard};
          color: ${colors.textMuted};
          cursor: pointer;
        }
        quick-asks-config-section .qa-ctx-chip.active {
          border-color: ${colors.accent};
          background: ${colors.accent}26;
          color: ${colors.textPrimary};
        }
        quick-asks-config-section .qa-form-actions {
          display: flex;
          align-items: center;
          gap: 8px;
        }
        quick-asks-config-section .qa-btn {
          font-family: ${fonts.mono};
          font-size: 11px;
          font-weight: 600;
          padding: 4px 10px;
          border-radius: ${radii.sm};
          border: 1px solid rgba(255, 255, 255, 0.12);
          background: ${colors.bgCard};
          color: ${colors.textSecondary};
          cursor: pointer;
        }
        quick-asks-config-section .qa-btn:hover {
          color: ${colors.textPrimary};
          border-color: ${colors.accent};
        }
        quick-asks-config-section .qa-btn--primary {
          border-color: ${colors.accent};
          background: ${colors.accent};
          color: #ffffff;
        }
        quick-asks-config-section .qa-btn--danger {
          color: ${colors.statusFail};
          border-color: ${colors.statusFail}55;
        }
        quick-asks-config-section .qa-error {
          font-size: 11px;
          color: ${colors.statusFail};
          margin: 0 0 8px 0;
        }
        quick-asks-config-section .qa-row {
          display: flex;
          flex-direction: column;
          gap: 8px;
          padding: 10px 0;
          border-bottom: 1px solid rgba(255, 255, 255, 0.12);
        }
        quick-asks-config-section .qa-row:last-child {
          border-bottom: none;
          padding-bottom: 0;
        }
        quick-asks-config-section .qa-row.is-hidden {
          opacity: 0.52;
        }
        quick-asks-config-section .qa-row-top {
          display: flex;
          align-items: flex-start;
          justify-content: space-between;
          gap: 12px;
        }
        quick-asks-config-section .qa-row-copy {
          min-width: 0;
          flex: 1;
          display: flex;
          flex-direction: column;
          gap: 4px;
        }
        quick-asks-config-section .qa-row-title {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 6px;
          font-size: ${fonts.sizeSm};
          font-weight: 600;
          color: ${colors.textPrimary};
        }
        quick-asks-config-section .qa-badge {
          font-family: ${fonts.mono};
          font-size: 10px;
          font-weight: 600;
          padding: 1px 6px;
          border-radius: 999px;
          border: 1px solid rgba(255, 255, 255, 0.12);
          color: ${colors.textSecondary};
          background: ${colors.bgSurface};
        }
        quick-asks-config-section .qa-badge--custom {
          border-color: ${colors.accent}66;
          color: ${colors.accentHover};
          background: ${colors.accent}18;
        }
        quick-asks-config-section .qa-badge--edited {
          border-color: ${colors.statusWarn}66;
          color: ${colors.statusWarn};
          background: ${colors.statusWarn}18;
        }
        quick-asks-config-section .qa-prompt-preview {
          font-family: ${fonts.mono};
          font-size: 11px;
          color: ${colors.textSecondary};
          line-height: 1.45;
          word-break: break-word;
        }
        quick-asks-config-section .qa-row-controls {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          flex-shrink: 0;
        }
        quick-asks-config-section .qa-empty {
          font-size: ${fonts.sizeXs};
          color: ${colors.textMuted};
          padding: 8px 0;
        }
      </style>
    `;
  }

  override render() {
    const presets = this._filteredPresets();
    const customized = hasQuickAskCustomizations(this._config);

    return html`
      ${this._renderStyles()}
      <div class="cp-section" data-testid="cc-settings-quick-asks">
        <div class="cp-section-title cp-section-title--row">
          <span>Quick Asks</span>
          <div class="qa-header-actions">
            <button
              type="button"
              class="qa-add-btn"
              data-testid="cc-quick-asks-add"
              @click=${() => this._startAdd()}
            >
              + Add custom Quick Ask
            </button>
            <button
              type="button"
              class="cp-reset-link"
              data-testid="cc-quick-asks-reset"
              ?disabled=${!customized}
              @click=${() => this._confirmReset()}
            >
              Reset to defaults
            </button>
          </div>
        </div>

        <div class="cp-auto-card">
          <div class="cp-auto-subtitle" style="margin-bottom: 10px;">
            Customize one-click prompts shown across Co-Pilot, Native Sessions, and Terminal
            Workers.
          </div>
          ${this._storageError
            ? html`<p class="qa-error" role="alert">${this._storageError}</p>`
            : nothing}

          <div class="qa-filter-row" role="tablist" aria-label="Filter Quick Asks by context">
            ${FILTER_TABS.map(
              (tab) => html`
                <button
                  type="button"
                  role="tab"
                  class="qa-filter-pill ${this._filter === tab.id ? 'active' : ''}"
                  data-testid=${`cc-quick-asks-filter-${tab.id}`}
                  aria-selected=${this._filter === tab.id ? 'true' : 'false'}
                  @click=${() => this._selectFilter(tab.id)}
                >
                  ${tab.label}
                </button>
              `,
            )}
          </div>

          ${this._adding
            ? html`
                <div class="qa-form" data-testid="cc-quick-asks-add-form">
                  <label class="qa-field">
                    <span>Label</span>
                    <input
                      class="qa-input"
                      data-testid="cc-quick-asks-new-label"
                      type="text"
                      maxlength=${QUICK_ASK_MAX_LABEL_LENGTH}
                      placeholder="e.g. Check release readiness"
                      .value=${this._newLabel}
                      @input=${(e: Event) => {
                        this._newLabel = (e.target as HTMLInputElement).value;
                        this._formError = '';
                      }}
                    />
                  </label>
                  <label class="qa-field">
                    <span>Prompt</span>
                    <textarea
                      class="qa-textarea"
                      data-testid="cc-quick-asks-new-prompt"
                      maxlength=${QUICK_ASK_MAX_PROMPT_LENGTH}
                      placeholder="Prompt text sent when clicked..."
                      .value=${this._newPrompt}
                      @input=${(e: Event) => {
                        this._newPrompt = (e.target as HTMLTextAreaElement).value;
                        this._formError = '';
                      }}
                    ></textarea>
                  </label>
                  <div class="qa-field">
                    <span>Contexts</span>
                    ${this._renderContextSelector(
                      this._newContexts,
                      (ctx) => {
                        this._newContexts = this._toggleContextInList(this._newContexts, ctx);
                        this._formError = '';
                      },
                      'cc-quick-asks-new-ctx',
                    )}
                  </div>
                  ${this._formError ? html`<p class="qa-error">${this._formError}</p>` : nothing}
                  <div class="qa-form-actions">
                    <button
                      type="button"
                      class="qa-btn qa-btn--primary"
                      data-testid="cc-quick-asks-save-new"
                      @click=${() => this._submitAdd()}
                    >
                      Save Quick Ask
                    </button>
                    <button
                      type="button"
                      class="qa-btn"
                      @click=${() => {
                        this._adding = false;
                        this._formError = '';
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              `
            : nothing}
          ${presets.length === 0
            ? html`<div class="qa-empty">No Quick Asks match this context yet.</div>`
            : presets.map((preset) => {
                const isEditing = this._editingId === preset.id;
                return html`
                  <div
                    class="qa-row ${preset.hidden ? 'is-hidden' : ''}"
                    data-testid=${`cc-quick-ask-row-${preset.id}`}
                  >
                    ${isEditing
                      ? html`
                          <div class="qa-form" style="margin-bottom:0">
                            <label class="qa-field">
                              <span>Label</span>
                              <input
                                class="qa-input"
                                data-testid=${`cc-quick-ask-edit-label-${preset.id}`}
                                type="text"
                                maxlength=${QUICK_ASK_MAX_LABEL_LENGTH}
                                .value=${this._editLabel}
                                @input=${(e: Event) => {
                                  this._editLabel = (e.target as HTMLInputElement).value;
                                  this._formError = '';
                                }}
                              />
                            </label>
                            <label class="qa-field">
                              <span>Prompt</span>
                              <textarea
                                class="qa-textarea"
                                data-testid=${`cc-quick-ask-edit-prompt-${preset.id}`}
                                maxlength=${QUICK_ASK_MAX_PROMPT_LENGTH}
                                .value=${this._editPrompt}
                                @input=${(e: Event) => {
                                  this._editPrompt = (e.target as HTMLTextAreaElement).value;
                                  this._formError = '';
                                }}
                              ></textarea>
                            </label>
                            <div class="qa-field">
                              <span>Contexts</span>
                              ${this._renderContextSelector(
                                this._editContexts,
                                (ctx) => {
                                  this._editContexts = this._toggleContextInList(
                                    this._editContexts,
                                    ctx,
                                  );
                                  this._formError = '';
                                },
                                `cc-quick-ask-edit-ctx-${preset.id}`,
                              )}
                            </div>
                            ${this._formError
                              ? html`<p class="qa-error">${this._formError}</p>`
                              : nothing}
                            <div class="qa-form-actions">
                              <button
                                type="button"
                                class="qa-btn qa-btn--primary"
                                data-testid=${`cc-quick-ask-save-${preset.id}`}
                                @click=${() => this._submitEdit(preset)}
                              >
                                Save
                              </button>
                              <button
                                type="button"
                                class="qa-btn"
                                @click=${() => {
                                  this._editingId = null;
                                  this._formError = '';
                                }}
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        `
                      : html`
                          <div class="qa-row-top">
                            <div class="qa-row-copy">
                              <div class="qa-row-title">
                                <span>${preset.label}</span>
                                ${preset.builtIn
                                  ? html`<span class="qa-badge">Built-in</span>`
                                  : html`<span class="qa-badge qa-badge--custom">Custom</span>`}
                                ${preset.edited
                                  ? html`<span class="qa-badge qa-badge--edited">Edited</span>`
                                  : nothing}
                                ${preset.contexts.map(
                                  (ctx) =>
                                    html`<span class="qa-badge">${CONTEXT_LABELS[ctx]}</span>`,
                                )}
                              </div>
                              <div class="qa-prompt-preview">${preset.prompt}</div>
                            </div>
                            <div class="qa-row-controls">
                              ${preset.builtIn
                                ? html`
                                    <label class="cp-switch-row">
                                      <input
                                        type="checkbox"
                                        data-testid=${`cc-quick-ask-toggle-${preset.id}`}
                                        .checked=${!preset.hidden}
                                        @change=${(e: Event) => {
                                          const visible = (e.target as HTMLInputElement).checked;
                                          this._config = toggleBuiltInQuickAsk(preset.id, !visible);
                                        }}
                                      />
                                      ${preset.hidden ? 'Hidden' : 'Shown'}
                                    </label>
                                  `
                                : nothing}
                              ${preset.builtIn && preset.edited
                                ? html`
                                    <button
                                      type="button"
                                      class="qa-btn"
                                      data-testid=${`cc-quick-ask-restore-${preset.id}`}
                                      @click=${() => {
                                        this._config = restoreBuiltInQuickAskOverride(preset.id);
                                      }}
                                    >
                                      Restore
                                    </button>
                                  `
                                : nothing}
                              <button
                                type="button"
                                class="qa-btn"
                                data-testid=${`cc-quick-ask-edit-${preset.id}`}
                                @click=${() => this._startEdit(preset)}
                              >
                                Edit
                              </button>
                              ${!preset.builtIn
                                ? html`
                                    <button
                                      type="button"
                                      class="qa-btn qa-btn--danger"
                                      data-testid=${`cc-quick-ask-delete-${preset.id}`}
                                      @click=${() => this._confirmDelete(preset)}
                                    >
                                      Delete
                                    </button>
                                  `
                                : nothing}
                            </div>
                          </div>
                        `}
                  </div>
                `;
              })}
        </div>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'quick-asks-config-section': QuickAsksConfigSection;
  }
}
