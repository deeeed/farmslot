// Choice buttons for planning and launch dialogs. Kept apart from planning-controls, which the
// cold-start filter bar loads, so only the lazy views that render choices download it.
import { html, nothing, type TemplateResult } from 'lit';

export function renderChoiceButtons<T extends string>(input: {
  options: readonly T[];
  value: T;
  onSelect: (value: T) => void;
  labels?: Partial<Record<T, string | TemplateResult>>;
  /** A heading starts each run of options that share a group. */
  groups?: Partial<Record<T, string>>;
  /** Small secondary text inside an option. */
  hints?: Partial<Record<T, string>>;
  /** Tooltip of an option. */
  titles?: Partial<Record<T, string>>;
  /** Options shown but not choosable now. */
  unavailable?: readonly T[];
  ariaLabel?: string;
  testId?: string;
  disabled?: boolean;
}) {
  const labels: Partial<Record<T, string | TemplateResult>> = input.labels ?? {};
  const groups: Partial<Record<T, string>> = input.groups ?? {};
  const hints: Partial<Record<T, string>> = input.hints ?? {};
  const titles: Partial<Record<T, string>> = input.titles ?? {};
  return html`<div
    class="choice-grid"
    role="group"
    aria-label=${input.ariaLabel ?? nothing}
    data-value=${input.value}
    data-testid=${input.testId ?? ''}
  >
    ${input.options.map(
      (option, index) =>
        html`${groups[option] &&
          (index === 0 || groups[input.options[index - 1]] !== groups[option])
            ? html`<span class="choice-group">${groups[option]}</span>`
            : nothing}<button
            class="choice-button ${option === input.value ? 'active' : ''}"
            aria-pressed=${String(option === input.value)}
            data-choice-value=${option}
            type="button"
            data-testid=${input.testId ? `${input.testId}-${option}` : ''}
            title=${titles[option] ?? nothing}
            ?disabled=${input.disabled || input.unavailable?.includes(option) === true}
            @click=${() => input.onSelect(option)}
          >
            ${labels[option] ?? option}${hints[option]
              ? html` <small class="choice-hint">${hints[option]}</small>`
              : nothing}
          </button>`,
    )}
  </div>`;
}
