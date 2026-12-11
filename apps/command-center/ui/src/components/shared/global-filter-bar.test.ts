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

function renderBar(slots: SlotStatus[], active: { projects?: string[]; machines?: string[] } = {}) {
  filters.projects = [...(active.projects ?? [])];
  filters.machines = [...(active.machines ?? [])];
  const bar = new GlobalFilterBar();
  bar.slots = slots;
  Reflect.get(bar, '_syncFromState').call(bar, { globalFilters: filters });
  return bar.render();
}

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

test('global filter chip styles meet AA contrast tokens instead of the muted text color', async () => {
  const { planningChoiceStyles } = await import('./planning-controls.js');
  const { colors } = await import('../../styles/theme-tokens.js');
  const cssText = planningChoiceStyles.cssText;
  const idleStart = cssText.indexOf('.choice-button {');
  const idle = cssText.slice(idleStart, cssText.indexOf('}', idleStart));
  assert.match(idle, new RegExp(`color: ${colors.textSecondary};`));
  assert.doesNotMatch(idle, new RegExp(colors.textMuted));
  assert.match(cssText, /\.choice-button\.active \{[^}]*font-weight: 700/);
});
