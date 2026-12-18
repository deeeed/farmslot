import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { nothing } from 'lit';

import type { SlotStatus } from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

const filters = { projects: [] as string[], machines: [] as string[] };
mock.module('../../state.js', {
  namedExports: {
    getState: () => ({ globalFilters: filters }),
    subscribe: () => () => {},
    updateGlobalFilters: (next: { projects: string[]; machines: string[] }) => {
      filters.projects = [...next.projects];
      filters.machines = [...next.machines];
    },
  },
});

const { GlobalFilterBar } = await import('./global-filter-bar.js');

function slot(project: string, machine: string, id = `${project}-${machine}`): SlotStatus {
  return {
    slot: id,
    machine,
    project,
    platform: 'cli',
    branch: 'main',
    repo: `/workspace/${project}`,
    session: `sess-${id}`,
    lifecycle: 'ready',
    phase: null,
    agent: 'idle',
    enabled: true,
    dispatchable: true,
    warm: false,
    taskId: null,
    taskFile: null,
    dispatchedAt: null,
    completedAt: null,
    runner: null,
    model: null,
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
    health: { ssh: 'LOCAL', device: '-', devserver: 'OK', fixtures: '-', cdp: '-' },
  };
}

function renderBar(
  slots: SlotStatus[],
  active: { projects?: string[]; machines?: string[] } = {},
  { expanded = true }: { expanded?: boolean } = {},
) {
  filters.projects = [...(active.projects ?? [])];
  filters.machines = [...(active.machines ?? [])];
  const bar = new GlobalFilterBar();
  bar.slots = slots;
  Reflect.set(bar, 'expanded', expanded);
  Reflect.get(bar, '_syncFromState').call(bar, { globalFilters: filters });
  return bar.render();
}

test('global filter bar collapses to a Filters trigger when no filter is active', () => {
  const rendered = litText(
    renderBar([slot('app-a', 'mac-1'), slot('app-b', 'mac-2')], {}, { expanded: false }),
  );
  assert.match(rendered, /data-filter-state=collapsed/);
  assert.match(rendered, /data-testid="global-filter-toggle"/);
  assert.doesNotMatch(rendered, /Projects:/);
  assert.doesNotMatch(rendered, /global-filter-active-chip/);
  assert.doesNotMatch(rendered, /Clear/);
});

test('global filter bar shows removable active chips with Clear while the picker stays closed', () => {
  const rendered = litText(
    renderBar(
      [slot('app-a', 'mac-1'), slot('app-b', 'mac-2')],
      { projects: ['app-a'], machines: ['mac-2'] },
      { expanded: false },
    ),
  );
  assert.match(rendered, /data-filter-state=active/);
  assert.equal(rendered.match(/global-filter-active-chip/g)?.length, 2);
  assert.match(rendered, /aria-label="?Remove project filter app-a/);
  assert.match(rendered, /aria-label="?Remove machine filter mac-2/);
  assert.match(rendered, /data-testid="global-filter-clear"/);
  assert.match(rendered, /Filters \(2\)/);
  assert.doesNotMatch(rendered, /Projects:/);
});

test('global filter bar returns nothing for a single-project, single-machine setup with no active filters', () => {
  assert.equal(renderBar([slot('app-a', 'mac-1')]), nothing);
  assert.equal(renderBar([]), nothing);
});

test('global filter bar renders only Projects when multiple projects share one machine', () => {
  const rendered = litText(renderBar([slot('app-a', 'mac-1'), slot('app-b', 'mac-1')]));
  assert.match(rendered, /Projects:/);
  assert.match(rendered, /global-filter-projects/);
  assert.doesNotMatch(rendered, /Machines:/);
  assert.doesNotMatch(rendered, /global-filter-machines/);
  assert.doesNotMatch(rendered, /<span class="sep">\|<\/span>/);
  assert.doesNotMatch(rendered, /Clear/);
});

test('global filter bar renders only Machines when one project spans multiple machines', () => {
  const rendered = litText(renderBar([slot('app-a', 'mac-1'), slot('app-a', 'mac-2')]));
  assert.match(rendered, /Machines:/);
  assert.match(rendered, /global-filter-machines/);
  assert.doesNotMatch(rendered, /Projects:/);
  assert.doesNotMatch(rendered, /global-filter-projects/);
  assert.doesNotMatch(rendered, /<span class="sep">\|<\/span>/);
  assert.doesNotMatch(rendered, /Clear/);
});

test('global filter bar renders both groups and divider when multiple projects and machines exist', () => {
  const rendered = litText(renderBar([slot('app-a', 'mac-1'), slot('app-b', 'mac-2')]));
  assert.match(rendered, /Projects:/);
  assert.match(rendered, /Machines:/);
  assert.match(rendered, /<span class="sep">\|<\/span>/);
});

test('global filter bar stays visible to clear active filters even on a single-project, single-machine fleet', () => {
  const projectActive = litText(renderBar([slot('app-a', 'mac-1')], { projects: ['app-a'] }));
  assert.match(projectActive, /Projects:/);
  assert.match(projectActive, /Clear/);
  assert.doesNotMatch(projectActive, /Machines:/);

  const machineActive = litText(renderBar([slot('app-a', 'mac-1')], { machines: ['mac-1'] }));
  assert.match(machineActive, /Machines:/);
  assert.match(machineActive, /Clear/);
  assert.doesNotMatch(machineActive, /Projects:/);

  const bothActive = litText(
    renderBar([slot('app-a', 'mac-1')], { projects: ['app-a'], machines: ['mac-1'] }),
  );
  assert.match(bothActive, /Projects:/);
  assert.match(bothActive, /Machines:/);
  assert.match(bothActive, /<span class="sep">\|<\/span>/);
  assert.match(bothActive, /Clear/);
});

test('global filter chips expose pressed state and mark the active filter with a check', () => {
  const rendered = litText(
    renderBar([slot('app-a', 'mac-1'), slot('app-b', 'mac-2')], { projects: ['app-a'] }),
  );
  assert.match(
    rendered,
    /class="choice-button active"[^>]*aria-pressed=true[^>]*global-filter-projects-app-a[^>]*>\s*<span class="choice-check" aria-hidden="true">✓<\/span>app-a/,
  );
  assert.match(rendered, /aria-pressed=false[^>]*global-filter-projects-app-b/);
  assert.equal(rendered.match(/choice-check/g)?.length, 1);
});

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r, g, b] = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** sRGB mix of `top` at `share` over `base`, matching `color-mix(in srgb, …)` and hex alpha. */
function mix(top: string, base: string, share: number): string {
  const channel = (hex: string, i: number) => parseInt(hex.slice(i, i + 2), 16);
  return `#${[1, 3, 5]
    .map((i) =>
      Math.round(channel(top, i) * share + channel(base, i) * (1 - share))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

test('global filter chips meet WCAG AA contrast on the filter bar surface', async () => {
  const { planningChoiceStyles } = await import('./planning-controls.js');
  const { colors } = await import('../../styles/theme-tokens.js');
  const cssText = planningChoiceStyles.cssText;
  const rule = (selector: string) => {
    const start = cssText.indexOf(`${selector} {`);
    return cssText.slice(start, cssText.indexOf('}', start));
  };
  const idle = rule('.choice-button');
  const active = rule('.choice-button.active');
  const surface = colors.bgSurface;
  // Idle chip: text and border colors as written in the rule.
  assert.match(idle, new RegExp(`color: ${colors.textSecondary};`));
  assert.match(idle, new RegExp(`border: 1px solid ${colors.textSecondary}bf;`));
  assert.ok(contrast(colors.textSecondary, surface) >= 4.5, 'idle text AA');
  assert.ok(contrast(mix(colors.textSecondary, surface, 0xbf / 255), surface) >= 3, 'idle border');
  // Active chip: 28% accent fill under primary text, accent-hover border.
  const fill = /color-mix\(in srgb, (#[0-9a-f]{6}) 28%, transparent\)/.exec(active)?.[1];
  assert.ok(fill, 'active fill is a 28% color-mix');
  assert.match(active, new RegExp(`color: ${colors.textPrimary};`));
  assert.match(active, new RegExp(`border-color: ${colors.accentHover};`));
  const activeFill = mix(fill, surface, 0.28);
  assert.ok(contrast(colors.textPrimary, activeFill) >= 4.5, 'active text AA');
  assert.ok(contrast(colors.accentHover, surface) >= 3, 'active border');
  assert.match(active, /font-weight: 700/);
});
