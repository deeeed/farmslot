export type SleekPickerBadgeTone = 'default' | 'accent' | 'ok' | 'warn' | 'fail';

export interface SleekPickerOption {
  value: string;
  label: string;
  subtitle?: string;
  badge?: string;
  badgeTone?: SleekPickerBadgeTone;
  /** Shown before `badge`. */
  extraBadges?: { text: string; tone?: SleekPickerBadgeTone }[];
  /** Percent done, drawn as a thin bar under the text. */
  progress?: number;
  group?: string;
  filterKey?: string;
  disabled?: boolean;
  keywords?: string;
}

export interface SleekPickerFilterPill {
  id: string;
  label: string;
  count?: number;
}

export interface SleekPickerGroup {
  name: string;
  options: SleekPickerOption[];
}

export interface SleekPickerKeyResult {
  handled: boolean;
  activeIndex: number;
  selectedOption?: SleekPickerOption;
  close?: boolean;
}

export function normalizeOptionLabel(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

const VALID_BADGE_TONES = new Set<SleekPickerBadgeTone>([
  'default',
  'accent',
  'ok',
  'warn',
  'fail',
]);

function parseBadgeTone(raw: string | null | undefined): SleekPickerBadgeTone | undefined {
  if (!raw) return undefined;
  return VALID_BADGE_TONES.has(raw as SleekPickerBadgeTone)
    ? (raw as SleekPickerBadgeTone)
    : undefined;
}

/** `tone:text` entries separated by `|`. */
function parseExtraBadges(raw: string) {
  return raw.split('|').map((entry) => {
    const [tone, ...text] = entry.split(':');
    return { text: text.join(':'), tone: parseBadgeTone(tone) };
  });
}

/** Reads one light-DOM `<option>` strictly as data. */
export function sleekPickerOptionFromElement(element: HTMLOptionElement): SleekPickerOption {
  const { dataset } = element;
  const progress = Number.parseInt(dataset.progress ?? '', 10);
  return {
    value: element.value,
    label: normalizeOptionLabel(element.label || element.textContent || element.value),
    subtitle: dataset.subtitle || undefined,
    badge: dataset.badge || undefined,
    badgeTone: parseBadgeTone(dataset.badgeTone),
    ...(dataset.extraBadges ? { extraBadges: parseExtraBadges(dataset.extraBadges) } : {}),
    ...(Number.isNaN(progress) ? {} : { progress: Math.min(100, Math.max(0, progress)) }),
    group: dataset.group || undefined,
    filterKey: dataset.filter || undefined,
    keywords: dataset.keywords || undefined,
    disabled: element.disabled,
  };
}

export function filterSleekPickerOptions(
  options: readonly SleekPickerOption[],
  query: string,
  activeFilter = 'all',
): SleekPickerOption[] {
  const needle = query.trim().toLowerCase();
  const usePill = Boolean(activeFilter && activeFilter !== 'all');
  return options.filter((option) => {
    if (usePill && option.filterKey !== activeFilter) return false;
    if (!needle) return true;
    const haystack = [
      option.label,
      option.subtitle,
      option.badge,
      option.group,
      option.value,
      option.keywords,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(needle);
  });
}

export function groupSleekPickerOptions(options: readonly SleekPickerOption[]): SleekPickerGroup[] {
  const groups: SleekPickerGroup[] = [];
  const byName = new Map<string, SleekPickerGroup>();
  for (const option of options) {
    const name = option.group?.trim() ?? '';
    let group = byName.get(name);
    if (!group) {
      group = { name, options: [] };
      byName.set(name, group);
      groups.push(group);
    }
    group.options.push(option);
  }
  return groups;
}

export function resolveSelectedOption(
  options: readonly SleekPickerOption[],
  value: string,
): SleekPickerOption | undefined {
  return options.find((option) => option.value === value);
}

export function resolveInitialActiveIndex(
  options: readonly SleekPickerOption[],
  selectedValue: string,
): number {
  const selectedIndex = options.findIndex(
    (option) => option.value === selectedValue && !option.disabled,
  );
  if (selectedIndex >= 0) return selectedIndex;
  return options.findIndex((option) => !option.disabled);
}

export function nextEnabledOptionIndex(
  options: readonly SleekPickerOption[],
  currentIndex: number,
  direction: 'next' | 'prev' | 'first' | 'last',
): number {
  if (!options.length) return -1;
  if (direction === 'first') {
    return options.findIndex((option) => !option.disabled);
  }
  if (direction === 'last') {
    for (let i = options.length - 1; i >= 0; i -= 1) {
      if (!options[i].disabled) return i;
    }
    return -1;
  }
  const delta = direction === 'next' ? 1 : -1;
  const start = currentIndex < 0 ? (delta > 0 ? -1 : options.length) : currentIndex;
  for (let step = 1; step <= options.length; step += 1) {
    const candidate = (start + delta * step + options.length) % options.length;
    if (!options[candidate].disabled) return candidate;
  }
  return -1;
}

export function handleSleekPickerKeydown(
  options: readonly SleekPickerOption[],
  activeIndex: number,
  key: string,
): SleekPickerKeyResult {
  if (key === 'Escape') {
    return { handled: true, activeIndex, close: true };
  }
  if (key === 'ArrowDown') {
    return {
      handled: true,
      activeIndex: nextEnabledOptionIndex(options, activeIndex, 'next'),
    };
  }
  if (key === 'ArrowUp') {
    return {
      handled: true,
      activeIndex: nextEnabledOptionIndex(options, activeIndex, 'prev'),
    };
  }
  if (key === 'Home') {
    return {
      handled: true,
      activeIndex: nextEnabledOptionIndex(options, activeIndex, 'first'),
    };
  }
  if (key === 'End') {
    return {
      handled: true,
      activeIndex: nextEnabledOptionIndex(options, activeIndex, 'last'),
    };
  }
  if (key === 'Enter') {
    const chosen =
      activeIndex >= 0 && activeIndex < options.length && !options[activeIndex].disabled
        ? options[activeIndex]
        : options.find((option) => !option.disabled);
    if (chosen) {
      return { handled: true, activeIndex, selectedOption: chosen, close: true };
    }
    return { handled: true, activeIndex };
  }
  return { handled: false, activeIndex };
}

const MODAL_FOCUSABLE_SELECTOR =
  'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href], [tabindex]:not([tabindex="-1"]):not(:disabled)';

export interface FocusableLike {
  focus(): void;
}

export interface FocusContainerLike {
  querySelectorAll(selector: string): Iterable<FocusableLike>;
}

/**
 * Traps Tab / Shift+Tab focus within an open modal dialog container.
 * Returns true when focus was wrapped or intercepted.
 */
export function trapModalTabKey(
  container: FocusContainerLike | null | undefined,
  event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'preventDefault' | 'stopPropagation'>,
  activeElement: unknown,
): boolean {
  if (event.key !== 'Tab' || !container) return false;
  const focusables = [...container.querySelectorAll(MODAL_FOCUSABLE_SELECTOR)];
  if (focusables.length === 0) {
    event.preventDefault();
    event.stopPropagation();
    return true;
  }
  const index = focusables.indexOf(activeElement as FocusableLike);
  if (event.shiftKey) {
    if (index <= 0) {
      event.preventDefault();
      event.stopPropagation();
      focusables[focusables.length - 1].focus();
      return true;
    }
    return false;
  }
  if (index === -1 || index >= focusables.length - 1) {
    event.preventDefault();
    event.stopPropagation();
    focusables[0].focus();
    return true;
  }
  return false;
}
