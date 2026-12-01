export type SleekPickerBadgeTone = 'default' | 'accent' | 'ok' | 'warn' | 'fail';

export interface SleekPickerOption {
  value: string;
  label: string;
  subtitle?: string;
  badge?: string;
  badgeTone?: SleekPickerBadgeTone;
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
