import { css, html, nothing, unsafeCSS } from 'lit';

import { colors, fonts, radii } from '../../styles/theme-tokens.js';

export const planningChoiceStyles = css`
  .choice-grid {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px;
  }
  .choice-button {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 8px;
    border: 1px solid ${unsafeCSS(colors.textSecondary)}bf;
    border-radius: ${unsafeCSS(radii.lg)};
    background: transparent;
    color: ${unsafeCSS(colors.textSecondary)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    line-height: 1.4;
  }
  .choice-button:hover {
    border-color: ${unsafeCSS(colors.accentHover)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .choice-button.active {
    background: color-mix(in srgb, ${unsafeCSS(colors.accent)} 28%, transparent);
    color: ${unsafeCSS(colors.textPrimary)};
    border-color: ${unsafeCSS(colors.accentHover)};
    font-weight: 700;
  }
  .choice-check {
    color: ${unsafeCSS(colors.accentHover)};
  }
  .choice-group {
    flex-basis: 100%;
    margin-top: 2px;
    color: ${unsafeCSS(colors.textMuted)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }
  .choice-hint {
    opacity: 0.7;
  }
`;

export function renderToggleChips<T extends string>(input: {
  options: readonly T[];
  selected: readonly T[];
  onToggle: (value: T) => void;
  labels?: Partial<Record<T, string>>;
  testId?: string;
}) {
  const labels: Partial<Record<T, string>> = input.labels ?? {};
  return html`<div class="choice-grid" data-testid=${input.testId ?? ''}>
    ${input.options.map(
      (option) =>
        html`<button
          class="choice-button ${input.selected.includes(option) ? 'active' : ''}"
          type="button"
          aria-pressed=${String(input.selected.includes(option))}
          data-testid=${input.testId ? `${input.testId}-${option}` : ''}
          @click=${() => input.onToggle(option)}
        >
          ${input.selected.includes(option)
            ? html`<span class="choice-check" aria-hidden="true">✓</span>`
            : nothing}${labels[option] ?? option}
        </button>`,
    )}
  </div>`;
}
