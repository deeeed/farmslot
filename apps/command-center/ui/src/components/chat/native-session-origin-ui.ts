import { css, html, nothing, type TemplateResult, unsafeCSS } from 'lit';

import {
  formatOpeningPromptPreview,
  formatOpeningPromptTimestamp,
  formatOpeningPromptTruncatedNotice,
  hasNativeSessionInstructions,
  type NativeSessionEvent,
  type NativeSessionInstructions,
  type NativeSessionOpeningPrompt,
  shouldShowOpeningPromptBanner,
} from '@farmslot/protocol';

import { colors, fonts } from '../../styles/theme-tokens.js';

export interface OpeningPromptCardOptions {
  openingPrompt?: NativeSessionOpeningPrompt;
  events: readonly NativeSessionEvent[];
  historyBefore?: number;
  expanded: boolean;
  onToggle: () => void;
  onReadEarlier?: () => void;
}

export interface SessionInstructionsDisclosureOptions {
  instructions?: NativeSessionInstructions;
  expanded: boolean;
  /** False where this view may not read the session's files. */
  canOpen: boolean;
  onToggle: () => void;
  onOpen: (source: string) => void;
}

/** Quiet collapsible banner shown at the top of a long native timeline when the opening prompt was evicted. */
export function renderOpeningPromptCard(
  options: OpeningPromptCardOptions,
): TemplateResult | typeof nothing {
  const { openingPrompt, events, historyBefore, expanded, onToggle, onReadEarlier } = options;
  if (!shouldShowOpeningPromptBanner({ openingPrompt, events, historyBefore }) || !openingPrompt) {
    return nothing;
  }
  const preview = formatOpeningPromptPreview(openingPrompt.text);
  const timestamp = formatOpeningPromptTimestamp(openingPrompt.at);
  return html`<section
    class="opening-prompt-card"
    data-testid="native-opening-prompt"
    data-expanded=${expanded ? 'true' : 'false'}
    aria-label="Opening prompt"
  >
    <button
      type="button"
      class="opening-prompt-toggle"
      data-testid="native-opening-prompt-toggle"
      aria-expanded=${expanded ? 'true' : 'false'}
      @click=${onToggle}
    >
      <span class="opening-prompt-badge">Started with</span>
      <span class="opening-prompt-preview">${preview}</span>
      ${timestamp ? html`<span class="opening-prompt-time">${timestamp}</span>` : nothing}
      <span class="opening-prompt-chevron" aria-hidden="true">${expanded ? '▾' : '▸'}</span>
    </button>
    ${expanded
      ? html`<div class="opening-prompt-body" data-testid="native-opening-prompt-body">
          <pre class="opening-prompt-text">${openingPrompt.text}</pre>
          ${openingPrompt.truncated
            ? html`<div class="opening-prompt-footer">
                <span class="opening-prompt-truncated"
                  >${formatOpeningPromptTruncatedNotice()}</span
                >
                ${onReadEarlier
                  ? html`<button
                      type="button"
                      class="opening-prompt-read-link"
                      data-testid="native-opening-prompt-read-earlier"
                      @click=${onReadEarlier}
                    >
                      Read earlier journal
                    </button>`
                  : nothing}
              </div>`
            : nothing}
        </div>`
      : nothing}
  </section>`;
}

/** Optional compact disclosure pill in the session identity bar for workspace instruction files and the text Farmslot appended at launch. */
export function renderSessionInstructionsDisclosure(
  options: SessionInstructionsDisclosureOptions,
): TemplateResult | typeof nothing {
  const { instructions, expanded, canOpen, onToggle, onOpen } = options;
  if (!hasNativeSessionInstructions(instructions) || !instructions) return nothing;
  const sources = instructions.sources ?? [];
  const label = sources.length > 0 ? `Instructions (${sources.length})` : 'Instructions';
  return html`<div
    class="session-instructions"
    data-testid="native-session-instructions"
    data-expanded=${expanded ? 'true' : 'false'}
  >
    <button
      type="button"
      class="session-instructions-pill"
      data-testid="native-session-instructions-toggle"
      aria-expanded=${expanded ? 'true' : 'false'}
      @click=${onToggle}
    >
      <span>${label}</span>
      <span class="session-instructions-chevron" aria-hidden="true">${expanded ? '▾' : '▸'}</span>
    </button>
    ${expanded
      ? html`<div
          class="session-instructions-panel"
          data-testid="native-session-instructions-panel"
        >
          ${sources.length > 0
            ? html`<div class="session-instructions-sources">
                <span class="session-instructions-heading">Instruction files</span>
                <div class="session-instructions-chips">
                  ${sources.map(
                    (source) =>
                      html`<button
                        type="button"
                        class="session-instructions-chip"
                        data-testid="native-session-instruction-file"
                        title=${canOpen ? `Preview ${source}` : 'Files are not available here'}
                        ?disabled=${!canOpen}
                        @click=${() => onOpen(source)}
                      >
                        ${source}
                      </button>`,
                  )}
                </div>
              </div>`
            : nothing}
          ${instructions.systemPrompt
            ? html`<div class="session-instructions-prompt-block">
                <span class="session-instructions-heading">Appended by Farmslot at launch</span>
                <pre class="session-instructions-prompt">${instructions.systemPrompt}</pre>
              </div>`
            : nothing}
          ${instructions.truncated
            ? html`<span class="session-instructions-truncated"
                >Instructions metadata truncated.</span
              >`
            : nothing}
        </div>`
      : nothing}
  </div>`;
}

export const nativeSessionOriginStyles = css`
  .opening-prompt-card {
    margin: calc(var(--timeline-pad, 12px) * -1) calc(var(--timeline-pad, 12px) * -1) 10px;
    border: 0;
    border-bottom: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgCard)};
    overflow: hidden;
  }
  .opening-prompt-card[data-expanded='false'] {
    position: sticky;
    top: 0;
    z-index: 4;
    background: ${unsafeCSS(colors.bgCard)};
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35);
  }
  .opening-prompt-toggle {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px var(--timeline-pad, 12px);
    border: 0;
    background: transparent;
    color: inherit;
    text-align: left;
    cursor: pointer;
    font: inherit;
  }
  .opening-prompt-toggle:hover {
    background: rgba(255, 255, 255, 0.04);
  }
  .opening-prompt-badge {
    flex-shrink: 0;
    padding: 2px 7px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(255, 255, 255, 0.05);
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 600;
  }
  .opening-prompt-preview {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: ${unsafeCSS(fonts.sizeSm)};
  }
  .opening-prompt-time,
  .opening-prompt-chevron,
  .opening-prompt-truncated {
    flex-shrink: 0;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .opening-prompt-body {
    border-top: 1px solid rgba(255, 255, 255, 0.08);
    padding: 10px 12px;
  }
  .opening-prompt-text,
  .session-instructions-prompt {
    margin: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-family: inherit;
    font-size: ${unsafeCSS(fonts.sizeSm)};
    line-height: 1.45;
    color: ${unsafeCSS(colors.textPrimary)};
    max-height: 320px;
    overflow: auto;
  }
  .opening-prompt-footer {
    margin-top: 8px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .opening-prompt-read-link {
    padding: 2px 8px;
    border-radius: 6px;
    border: 1px solid rgba(255, 255, 255, 0.16);
    background: rgba(255, 255, 255, 0.05);
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    cursor: pointer;
  }
  .session-instructions {
    display: inline-flex;
    flex-direction: column;
    gap: 6px;
  }
  .session-instructions-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 8px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(255, 255, 255, 0.04);
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 600;
    cursor: pointer;
  }
  .session-instructions-panel {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(255, 255, 255, 0.03);
    max-width: 640px;
  }
  .session-instructions-heading,
  .session-instructions-truncated {
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 600;
  }
  .session-instructions-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 4px;
  }
  .session-instructions-chip {
    padding: 2px 7px;
    border-radius: 6px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.05);
    color: ${unsafeCSS(colors.textPrimary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-family: ${unsafeCSS(fonts.mono)};
    cursor: pointer;
  }
  .session-instructions-chip:hover:not(:disabled) {
    background: ${unsafeCSS(colors.bgCardHover)};
  }
  .session-instructions-chip:focus-visible {
    outline: 2px solid ${unsafeCSS(colors.accent)};
    outline-offset: 1px;
  }
  .session-instructions-chip:disabled {
    color: ${unsafeCSS(colors.textMuted)};
    cursor: default;
  }
`;
