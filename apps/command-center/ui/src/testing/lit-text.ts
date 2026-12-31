/**
 * Test helpers for asserting on lit templates without a DOM. The unit tests run
 * in plain node, so a rendered template is inspected through its `strings` and
 * `values` rather than through elements.
 */

import { repeat } from 'lit/directives/repeat.js';

function directiveOf(value: unknown): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, '_$litDirective$')
    : undefined;
}

const REPEAT = directiveOf(repeat([], () => ''));

/** The rows of a `repeat(items, key, template)` or `repeat(items, template)`, else the value. */
function openRepeat(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || directiveOf(value) !== REPEAT) return value;
  const [items, keyOrTemplate, template = keyOrTemplate] = Reflect.get(value, 'values');
  return Array.from(items, (item, index) => template(item, index));
}

interface TemplateLike {
  strings: readonly string[];
  values: readonly unknown[];
}

function isTemplateLike(value: unknown): value is TemplateLike {
  return typeof value === 'object' && value !== null && 'strings' in value && 'values' in value;
}

/**
 * Flatten a lit TemplateResult (and nested results/arrays) into its rendered
 * text by interleaving the static `strings` with the resolved dynamic `values`.
 * Sentinels such as `nothing` have neither, so they collapse to ''.
 */
export function litText(rendered: unknown): string {
  const value = openRepeat(rendered);
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(litText).join('');
  if (isTemplateLike(value)) {
    const { strings, values } = value;
    return strings
      .map((chunk, index) => chunk + (index < values.length ? litText(values[index]) : ''))
      .join('');
  }
  return '';
}

/**
 * Every value bound to a named binding, e.g. each `@click=` handler in a list, so
 * a test can assert on bindings that never reach the rendered text. A template's
 * own bindings come before those of the templates nested in it.
 */
export function litBindings(rendered: unknown, binding: string | RegExp): unknown[] {
  const value = openRepeat(rendered);
  if (Array.isArray(value)) return value.flatMap((entry) => litBindings(entry, binding));
  if (!isTemplateLike(value)) return [];
  const { strings, values } = value;
  const own = values.filter((_, index) => {
    const chunk = strings[index].trimEnd();
    return typeof binding === 'string' ? chunk.endsWith(binding) : chunk.search(binding) !== -1;
  });
  return [...own, ...values.flatMap((nested) => litBindings(nested, binding))];
}

/** The first value bound to a named binding, e.g. `litBinding(result, '?open=')`. */
export function litBinding(value: unknown, binding: string | RegExp): unknown {
  return litBindings(value, binding).find((found) => found !== undefined);
}

/** Find the `@click=` handler bound to the `<button>` with `data-testid="${testId}"`. */
export function litButtonClick(rendered: unknown, testId: string): (() => unknown) | undefined {
  const value = openRepeat(rendered);
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = litButtonClick(entry, testId);
      if (found) return found;
    }
    return undefined;
  }
  if (!isTemplateLike(value)) return undefined;
  for (let i = 0; i < value.strings.length; i += 1) {
    if (value.strings[i].includes(`data-testid="${testId}"`)) {
      for (let j = i; j < value.values.length; j += 1) {
        if (value.strings[j].trimEnd().endsWith('@click=')) {
          return value.values[j] as () => unknown;
        }
        if (j > i && value.strings[j].includes('</button>')) break;
      }
    }
  }
  for (const nested of value.values) {
    const found = litButtonClick(nested, testId);
    if (found) return found;
  }
  return undefined;
}
