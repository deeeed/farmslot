// Choice buttons for planning and launch dialogs. Kept apart from planning-controls, which the
// cold-start filter bar loads, so only the lazy views that render choices download it.
import { html, nothing, type TemplateResult } from 'lit';

/** What a plain key picks in a group: an arrow the usable option next to `focused`, a number its place. */
export function choiceForKey<T extends string>(
  key: string,
  options: readonly T[],
  focused: T,
  unavailable: readonly T[] = [],
): T | undefined {
  const usable = options.filter((option) => !unavailable.includes(option));
  if (/^[1-9]$/.test(key)) return usable.find((option) => option === options[Number(key) - 1]);
  const at = usable.indexOf(focused);
  if (key === 'ArrowRight' || key === 'ArrowDown') return usable[(at + 1) % usable.length];
  if (key === 'ArrowLeft' || key === 'ArrowUp') return usable.at(at < 0 ? -1 : at - 1);
  return undefined;
}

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
  /** Arrow and number keys pick while the group has the focus. */
  keys?: boolean;
  testId?: string;
  disabled?: boolean;
}) {
  const labels: Partial<Record<T, string | TemplateResult>> = input.labels ?? {};
  const groups: Partial<Record<T, string>> = input.groups ?? {};
  const hints: Partial<Record<T, string>> = input.hints ?? {};
  const titles: Partial<Record<T, string>> = input.titles ?? {};
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || input.disabled) return;
    // Tab moves the focus without choosing, so an arrow starts from the focused button.
    const target = event.target instanceof HTMLElement ? event.target.dataset.choiceValue : '';
    const focused = input.options.find((option) => option === target) ?? input.value;
    const next = choiceForKey(event.key, input.options, focused, input.unavailable);
    if (next === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.currentTarget instanceof HTMLElement)
      [...event.currentTarget.querySelectorAll('button')]
        .find((button) => button.dataset.choiceValue === next)
        ?.focus();
    input.onSelect(next);
  };
  return html`<div
    class="choice-grid"
    role="group"
    aria-label=${input.ariaLabel ?? nothing}
    data-value=${input.value}
    data-testid=${input.testId ?? ''}
    @keydown=${input.keys ? onKeyDown : nothing}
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
