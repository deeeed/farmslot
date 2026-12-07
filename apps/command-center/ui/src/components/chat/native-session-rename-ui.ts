import { css, html, nothing, type TemplateResult, unsafeCSS } from 'lit';

import { NATIVE_SESSION_NAME_MAX_LENGTH } from '@farmslot/protocol';

import { colors, fonts } from '../../styles/theme-tokens.js';

export interface NativeSessionRenameControlContext {
  currentName?: string;
  open: boolean;
  draft: string;
  saving?: boolean;
  error?: string;
  disabled?: boolean;
  onStart: () => void;
  onInput: (value: string) => void;
  onSave: () => void;
  onCancel: () => void;
}

export function renderNativeSessionRenameControl(
  ctx: NativeSessionRenameControlContext,
): TemplateResult {
  const trimmedCurrent = ctx.currentName?.trim();
  if (!ctx.open) {
    return html`<button
      type="button"
      class=${trimmedCurrent
        ? 'session-rename-btn session-rename-btn--named'
        : 'session-rename-btn'}
      data-testid="native-session-rename-btn"
      title=${trimmedCurrent ? `Rename session "${trimmedCurrent}"` : 'Name this session'}
      aria-label=${trimmedCurrent ? `Rename session ${trimmedCurrent}` : 'Name session'}
      ?disabled=${Boolean(ctx.disabled)}
      @click=${ctx.onStart}
    >
      <span class="session-rename-label">${trimmedCurrent || 'Name session'}</span>
      <span class="session-rename-glyph" aria-hidden="true">✎</span>
    </button>`;
  }

  return html`<form
    class="session-rename-form"
    data-testid="native-session-rename-form"
    @submit=${(event: Event) => {
      event.preventDefault();
      ctx.onSave();
    }}
  >
    <input
      type="text"
      class="session-rename-input"
      data-testid="native-session-rename-input"
      aria-label="Session name"
      maxlength=${NATIVE_SESSION_NAME_MAX_LENGTH}
      placeholder="Session name (empty clears)…"
      .value=${ctx.draft}
      ?disabled=${Boolean(ctx.saving)}
      @input=${(event: Event) => ctx.onInput((event.target as HTMLInputElement).value)}
      @keydown=${(event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          ctx.onCancel();
        }
      }}
    />
    <button
      type="submit"
      class="session-rename-action primary"
      data-testid="native-session-rename-save"
      ?disabled=${Boolean(ctx.saving)}
    >
      ${ctx.saving ? 'Saving…' : 'Save'}
    </button>
    <button
      type="button"
      class="session-rename-action"
      data-testid="native-session-rename-cancel"
      ?disabled=${Boolean(ctx.saving)}
      @click=${ctx.onCancel}
    >
      Cancel
    </button>
    ${ctx.error
      ? html`<span
          class="session-rename-error"
          role="alert"
          data-testid="native-session-rename-error"
          >${ctx.error}</span
        >`
      : nothing}
  </form>`;
}

export const nativeSessionRenameStyles = css`
  .session-rename-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 8px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textSecondary)};
    background: transparent;
    border: 1px dashed #323252;
    max-width: 240px;
  }
  .session-rename-btn--named {
    color: ${unsafeCSS(colors.textPrimary)};
    background: rgba(99, 102, 241, 0.12);
    border: 1px solid rgba(99, 102, 241, 0.35);
    font-weight: 600;
  }
  .session-rename-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .session-rename-glyph {
    opacity: 0.72;
    flex-shrink: 0;
  }
  .session-rename-form {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    max-width: 100%;
  }
  .session-rename-input {
    padding: 3px 8px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    width: min(200px, 45vw);
    min-width: 110px;
  }
  .session-rename-action {
    padding: 3px 8px;
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .session-rename-error {
    color: ${unsafeCSS(colors.statusFail)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    overflow-wrap: anywhere;
  }
`;
