import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  isNativeSessionBetweenTurns,
  Methods,
  type NativeSessionCatalogResult,
  type NativeSessionInfo,
  type NativeSessionSetModelResult,
  type ReviewSelection,
} from '@farmslot/protocol';
import {
  nativeModelChange,
  nativeModelPicker,
  type ReviewDispatchViewModel,
} from '@farmslot/review-dispatch';

import '../shared/review-dispatch-picker.js';

import { colors, fonts } from '../../styles/theme-tokens.js';
import { renderRunnerModelBadge } from '../shared/runner-model-badge-render.js';

import type { NativeSessionApi } from './native-workspace/native-session-api.js';

export interface NativeModelSwitchContext {
  api: NativeSessionApi;
  catalog: NativeSessionCatalogResult;
  onSwitched: (session: NativeSessionInfo) => void;
  /** Opens the rollover to another runner, where the session can roll over. */
  onContinueElsewhere?: () => void;
}

interface HeaderModelContext {
  compact?: boolean;
  busy?: boolean;
  connected?: boolean;
  modelSwitch?: NativeModelSwitchContext;
}

/** The header's runner and model badge, which opens the model and effort choices. */
@customElement('native-session-model-switch')
export class NativeSessionModelSwitch extends LitElement {
  @property({ attribute: false }) session?: NativeSessionInfo;
  @property({ attribute: false }) context?: NativeModelSwitchContext;
  @property({ type: Boolean }) disabled = false;
  @state() private picker?: ReviewDispatchViewModel;
  @state() private saving = false;
  @state() private error = '';
  private initial?: Pick<ReviewSelection, 'model' | 'effort'>;

  static styles = css`
    :host {
      display: inline-flex;
      min-width: 0;
      max-width: 100%;
    }
    button {
      font: inherit;
      font-size: 12px;
      color: ${unsafeCSS(colors.textPrimary)};
      background: ${unsafeCSS(colors.bgCard)};
      border: 1px solid #323252;
      border-radius: 6px;
      padding: 6px 10px;
      cursor: pointer;
    }
    button:hover:not(:disabled) {
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    button:focus-visible {
      outline: 2px solid ${unsafeCSS(colors.accentHover)};
      outline-offset: 2px;
    }
    button:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    .open {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      min-width: 0;
      max-width: 100%;
      padding: 2px 6px 2px 2px;
    }
    /* The button is the control; the badge inside only shows. */
    runner-model-badge {
      pointer-events: none;
    }
    .primary {
      background: rgba(99, 102, 241, 0.24);
      border-color: ${unsafeCSS(colors.accent)};
      font-weight: 600;
    }
    dialog {
      box-sizing: border-box;
      width: min(560px, calc(100vw - 24px));
      max-height: calc(100dvh - 48px);
      overflow: auto;
      padding: 14px;
      border: 1px solid #323252;
      border-radius: 8px;
      background: ${unsafeCSS(colors.bgSurface)};
      color: ${unsafeCSS(colors.textPrimary)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: 12px;
      line-height: 1.45;
    }
    dialog::backdrop {
      background: rgba(0, 0, 0, 0.5);
    }
    h2 {
      margin: 0 0 10px;
      font-size: 13px;
    }
    p {
      margin: 10px 0;
      color: ${unsafeCSS(colors.textSecondary)};
      overflow-wrap: anywhere;
    }
    p.error {
      color: #f87171;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
  `;

  protected override willUpdate(changed: Map<PropertyKey, unknown>) {
    const before = changed.get('session');
    // Another conversation took this header: its choices are not this one's.
    if (before && (before as NativeSessionInfo).id !== this.session?.id) this.close();
  }

  private get dialog(): HTMLDialogElement | null {
    return this.renderRoot.querySelector('dialog');
  }

  private async open() {
    if (!this.session || !this.context) return;
    this.picker = nativeModelPicker(this.context.catalog, this.session);
    this.initial = this.picker?.selection;
    this.error = '';
    await this.updateComplete;
    this.dialog?.showModal();
  }

  private close() {
    this.dialog?.close();
    this.picker = undefined;
    this.error = '';
  }

  private change() {
    const selection = this.picker?.selection;
    return selection && this.initial && this.picker?.valid
      ? nativeModelChange(this.initial, selection)
      : undefined;
  }

  private async apply() {
    const { session, context } = this;
    const change = this.change();
    if (!session || !context || !change || this.saving) return;
    this.saving = true;
    this.error = '';
    try {
      const result = await context.api.request<NativeSessionSetModelResult>(
        Methods.NATIVE_SESSION_SET_MODEL,
        { sessionId: session.id, executionNodeId: session.executionNodeId, ...change },
      );
      if (this.session?.id !== session.id) return;
      context.onSwitched(result.session);
      this.close();
    } catch (error) {
      if (this.session?.id === session.id)
        this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.saving = false;
    }
  }

  private renderDialog(session: NativeSessionInfo) {
    const betweenTurns = isNativeSessionBetweenTurns(session);
    const elsewhere = this.context?.onContinueElsewhere;
    return html`<dialog
      aria-label="Model and effort"
      data-testid="native-session-model-dialog"
      @close=${() => (this.picker = undefined)}
      @keydown=${(event: KeyboardEvent) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
      @click=${(event: MouseEvent) => {
        if (event.target === this.dialog) this.close();
      }}
    >
      <h2>Model and effort</h2>
      ${this.picker
        ? html`<review-dispatch-picker
            .viewModel=${this.picker}
            .discover=${false}
            .disabled=${this.saving || this.disabled || !betweenTurns}
            @review-dispatch-change=${() => this.requestUpdate()}
          ></review-dispatch-picker>`
        : nothing}
      <p>
        ${betweenTurns
          ? 'The runner stops, and your next message resumes this conversation on the new setting.'
          : 'Wait for the current turn to finish before changing the model.'}
      </p>
      ${this.error
        ? html`<p class="error" role="alert" data-testid="native-session-model-error">
            ${this.error}
          </p>`
        : nothing}
      <div class="actions">
        <button
          type="button"
          class="primary"
          data-testid="native-session-model-apply"
          ?disabled=${this.saving || this.disabled || !betweenTurns || !this.change()}
          @click=${() => void this.apply()}
        >
          ${this.saving ? 'Changing…' : 'Apply'}
        </button>
        ${elsewhere
          ? html`<button
              type="button"
              data-testid="native-session-continue-elsewhere"
              ?disabled=${this.saving}
              @click=${() => {
                this.close();
                elsewhere();
              }}
            >
              Continue in another runner
            </button>`
          : nothing}
        <button type="button" ?disabled=${this.saving} @click=${() => this.close()}>Cancel</button>
      </div>
    </dialog>`;
  }

  render() {
    const { session } = this;
    if (!session) return nothing;
    const model = session.observedModel || session.model;
    const effort = session.effort;
    return html`<button
        type="button"
        class="open"
        data-testid="native-session-model-open"
        aria-haspopup="dialog"
        aria-label=${`Change model or effort: ${session.runner}, ${model ?? 'default model'}${effort ? `, ${effort} effort` : ''}`}
        title="Change model or effort"
        @click=${() => void this.open()}
      >
        ${renderRunnerModelBadge({ runner: session.runner, model, effort })}
        <span aria-hidden="true">▾</span>
      </button>
      ${this.renderDialog(session)}`;
  }
}

/** The header's model: the picker where it can change, a plain badge where it is set elsewhere. */
export function renderHeaderModel(
  { compact, busy, connected, modelSwitch }: HeaderModelContext,
  session: NativeSessionInfo | undefined,
) {
  if (!session || compact) return nothing;
  if (!modelSwitch)
    return renderRunnerModelBadge({
      runner: session.runner,
      model: session.observedModel || session.model,
    });
  return html`<native-session-model-switch
    .session=${session}
    .context=${modelSwitch}
    ?disabled=${busy || !connected}
  ></native-session-model-switch>`;
}

declare global {
  interface HTMLElementTagNameMap {
    'native-session-model-switch': NativeSessionModelSwitch;
  }
}
