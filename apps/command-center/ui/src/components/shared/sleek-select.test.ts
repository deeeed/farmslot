import assert from 'node:assert/strict';
import { test } from 'node:test';

import { litText } from '../../testing/lit-text.js';

import {
  filterSleekPickerOptions,
  groupSleekPickerOptions,
  handleSleekPickerKeydown,
  nextEnabledOptionIndex,
  resolveInitialActiveIndex,
  resolveSelectedOption,
  type SleekPickerOption,
  trapModalTabKey,
} from './sleek-picker-model.js';
import { SleekSelect } from './sleek-select.js';

const SAMPLE_OPTIONS: SleekPickerOption[] = [
  {
    value: 'ws-1',
    label: 'farmslot-1',
    subtitle: '/Users/dev/farmslot',
    badge: 'macpro',
    group: 'farmslot',
    filterKey: 'macpro',
  },
  {
    value: 'ws-disabled',
    label: 'offline-slot',
    subtitle: '/Users/dev/offline',
    badge: 'offline',
    group: 'farmslot',
    filterKey: 'mini',
    disabled: true,
  },
  {
    value: 'ws-2',
    label: 'mobile-1',
    subtitle: '/Users/dev/metamask-mobile',
    badge: 'macwork',
    group: 'metamask-mobile',
    filterKey: 'macwork',
    keywords: 'ios android expo',
  },
  {
    value: 'ws-3',
    label: 'farmslot-2',
    subtitle: '/Users/dev/farmslot-2',
    badge: 'macwork',
    group: 'farmslot',
    filterKey: 'macwork',
  },
];

test('filterSleekPickerOptions filters by search query across label, subtitle, badge, group, and keywords', () => {
  assert.deepEqual(
    filterSleekPickerOptions(SAMPLE_OPTIONS, 'expo').map((o) => o.value),
    ['ws-2'],
  );
  assert.deepEqual(
    filterSleekPickerOptions(SAMPLE_OPTIONS, 'farmslot-2').map((o) => o.value),
    ['ws-3'],
  );
  assert.deepEqual(
    filterSleekPickerOptions(SAMPLE_OPTIONS, 'macpro').map((o) => o.value),
    ['ws-1'],
  );
});

test('filterSleekPickerOptions combines horizontal filter pill and search query', () => {
  assert.deepEqual(
    filterSleekPickerOptions(SAMPLE_OPTIONS, '', 'macwork').map((o) => o.value),
    ['ws-2', 'ws-3'],
  );
  assert.deepEqual(
    filterSleekPickerOptions(SAMPLE_OPTIONS, 'farmslot', 'macwork').map((o) => o.value),
    ['ws-3'],
  );
  assert.equal(filterSleekPickerOptions(SAMPLE_OPTIONS, '', 'all').length, 4);
});

test('groupSleekPickerOptions preserves group ordering and combines matching groups', () => {
  const groups = groupSleekPickerOptions(SAMPLE_OPTIONS);
  assert.deepEqual(
    groups.map((g) => ({ name: g.name, values: g.options.map((o) => o.value) })),
    [
      { name: 'farmslot', values: ['ws-1', 'ws-disabled', 'ws-3'] },
      { name: 'metamask-mobile', values: ['ws-2'] },
    ],
  );
});

test('keyboard navigation skips disabled options and supports ArrowDown, ArrowUp, Home, End, Enter, Escape', () => {
  assert.equal(resolveInitialActiveIndex(SAMPLE_OPTIONS, 'ws-2'), 2);
  assert.equal(resolveInitialActiveIndex(SAMPLE_OPTIONS, 'ws-disabled'), 0);
  assert.equal(resolveSelectedOption(SAMPLE_OPTIONS, 'ws-3')?.label, 'farmslot-2');

  // ArrowDown from 0 skips disabled index 1 -> lands on 2
  assert.equal(nextEnabledOptionIndex(SAMPLE_OPTIONS, 0, 'next'), 2);
  // ArrowDown from last index 3 wraps to 0
  assert.equal(nextEnabledOptionIndex(SAMPLE_OPTIONS, 3, 'next'), 0);
  // ArrowUp from 2 skips disabled index 1 -> lands on 0
  assert.equal(nextEnabledOptionIndex(SAMPLE_OPTIONS, 2, 'prev'), 0);
  assert.equal(nextEnabledOptionIndex(SAMPLE_OPTIONS, 0, 'last'), 3);
  assert.equal(nextEnabledOptionIndex(SAMPLE_OPTIONS, 3, 'first'), 0);

  const down = handleSleekPickerKeydown(SAMPLE_OPTIONS, 0, 'ArrowDown');
  assert.equal(down.handled, true);
  assert.equal(down.activeIndex, 2);

  const enter = handleSleekPickerKeydown(SAMPLE_OPTIONS, 2, 'Enter');
  assert.equal(enter.handled, true);
  assert.equal(enter.close, true);
  assert.equal(enter.selectedOption?.value, 'ws-2');

  const esc = handleSleekPickerKeydown(SAMPLE_OPTIONS, 2, 'Escape');
  assert.equal(esc.handled, true);
  assert.equal(esc.close, true);
  assert.equal(esc.selectedOption, undefined);

  const other = handleSleekPickerKeydown(SAMPLE_OPTIONS, 2, 'a');
  assert.equal(other.handled, false);
});

interface SleekSelectHarness {
  value: string;
  opened: boolean;
  query: string;
  currentFilter: string;
  activeIndex: number;
  openPicker(): Promise<void>;
  render(): unknown;
}

test('SleekSelect renders dark trigger closed and sleek modal with pills, search, checkmark, and zero <select>', async () => {
  const picker = Object.create(SleekSelect.prototype) as SleekSelectHarness;
  Object.defineProperty(picker, 'updateComplete', { value: Promise.resolve(true) });
  Object.assign(picker, {
    requestUpdate: () => undefined,
    renderRoot: { querySelector: () => null },
    listboxId: 'test-listbox',
    value: 'ws-2',
    options: SAMPLE_OPTIONS,
    filterPills: [
      { id: 'all', label: 'All', count: 4 },
      { id: 'macpro', label: 'macpro', count: 1 },
      { id: 'macwork', label: 'macwork', count: 2 },
    ],
    activeFilter: 'all',
    currentFilter: 'all',
    mode: 'modal',
    heading: 'Pick workspace',
    description: 'Choose a slot across nodes.',
    placeholder: 'Choose…',
    searchable: true,
    searchPlaceholder: 'Search…',
    disabled: false,
    compact: false,
    opened: false,
    query: '',
    activeIndex: -1,
    fieldsetDisabled: false,
  });

  const closedHtml = litText(picker.render());
  assert.match(closedHtml, /mobile-1/);
  assert.doesNotMatch(closedHtml, /<select\b/i);
  assert.doesNotMatch(closedHtml, /sleek-select-backdrop/);

  await picker.openPicker();
  assert.equal(picker.opened, true);
  assert.equal(picker.activeIndex, 2);

  const openHtml = litText(picker.render());
  assert.match(openHtml, /sleek-select-backdrop/);
  assert.match(openHtml, /Pick workspace/);
  assert.match(openHtml, /data-filter-pill=macwork/);
  assert.match(openHtml, /✓/);
  assert.doesNotMatch(openHtml, /<select\b/i);

  // Filter pill narrows rendered listbox to macpro only and preserves data-choice-value for CDP proofs
  (Reflect.get(picker, 'onFilterPillClick') as (pillId: string) => void).call(picker, 'macpro');
  const filteredHtml = litText(picker.render());
  assert.match(filteredHtml, /data-option-value=ws-1/);
  assert.match(filteredHtml, /data-choice-value=ws-1/);
  assert.match(filteredHtml, /data-choice-label=farmslot-1/);
  assert.doesNotMatch(filteredHtml, /data-option-value=ws-2/);
  assert.match(filteredHtml, /1 option/);

  // Enter via panel keydown selects active option and closes modal
  const dispatched: string[] = [];
  Object.defineProperty(picker, 'dispatchEvent', {
    value: (event: Event) => {
      dispatched.push(event.type);
      return true;
    },
  });
  (Reflect.get(picker, 'onPanelKeydown') as (event: Partial<KeyboardEvent>) => void).call(picker, {
    key: 'Enter',
    preventDefault: () => undefined,
    stopPropagation: () => undefined,
  });
  assert.equal(picker.value, 'ws-1');
  assert.equal(picker.opened, false);
  assert.deepEqual(dispatched, ['input', 'change', 'sleek-select-change']);
});

test('SleekSelect supports popover mode without modal backdrop', () => {
  const picker = Object.create(SleekSelect.prototype) as SleekSelectHarness;
  Object.assign(picker, {
    requestUpdate: () => undefined,
    listboxId: 'test-popover',
    value: 'ws-1',
    options: SAMPLE_OPTIONS,
    filterPills: [],
    activeFilter: 'all',
    currentFilter: 'all',
    mode: 'popover',
    heading: 'Pick workspace',
    description: '',
    placeholder: 'Choose…',
    searchable: false,
    searchPlaceholder: 'Search…',
    disabled: false,
    compact: true,
    opened: true,
    query: '',
    activeIndex: 0,
    fieldsetDisabled: false,
  });
  const html = litText(picker.render());
  assert.match(html, /sleek-select-popover/);
  assert.doesNotMatch(html, /sleek-select-backdrop/);
  assert.doesNotMatch(html, /<select\b/i);
});

test('trapModalTabKey keeps Tab and Shift+Tab focus contained inside open modal dialogs', () => {
  const focused: string[] = [];
  const first = { focus: () => focused.push('first') };
  const middle = { focus: () => focused.push('middle') };
  const last = { focus: () => focused.push('last') };
  const container = { querySelectorAll: () => [first, middle, last] };

  let prevented = 0;
  let stopped = 0;
  const makeEvent = (shiftKey: boolean) => ({
    key: 'Tab',
    shiftKey,
    preventDefault: () => {
      prevented += 1;
    },
    stopPropagation: () => {
      stopped += 1;
    },
  });

  // Tab from last wraps to first
  assert.equal(trapModalTabKey(container, makeEvent(false), last), true);
  assert.deepEqual(focused, ['first']);
  assert.equal(prevented, 1);
  assert.equal(stopped, 1);

  // Shift+Tab from first wraps to last
  assert.equal(trapModalTabKey(container, makeEvent(true), first), true);
  assert.deepEqual(focused, ['first', 'last']);

  // Tab from middle lets browser move naturally
  assert.equal(trapModalTabKey(container, makeEvent(false), middle), false);
  assert.deepEqual(focused, ['first', 'last']);

  // Tab when focus escaped outside modal pulls focus back to first
  assert.equal(trapModalTabKey(container, makeEvent(false), { focus: () => undefined }), true);
  assert.deepEqual(focused, ['first', 'last', 'first']);
});
