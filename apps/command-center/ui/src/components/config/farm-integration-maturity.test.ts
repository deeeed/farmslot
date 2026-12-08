import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import {
  PROJECT_INTEGRATION_CAPABILITY_IDS,
  type ProjectIntegrationMaturity,
  type ProjectIntegrationMaturityResult,
} from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';
import type { CopilotPromptRequestDetail } from '../chat/copilot-handoff-prompts.js';

const gateway: { workspaceAccess?: 'farm' | 'readonly'; connectionState?: string } = {
  workspaceAccess: 'readonly',
  connectionState: 'connected',
};
mock.module('../../gateway-client.js', { namedExports: { gateway } });

const {
  buildFarmMaturityCopilotPrompt,
  CAPABILITY_GUIDE,
  FarmIntegrationMaturity,
  formatCapabilityTooltip,
  formatLevelTooltip,
  MATURITY_LEVEL_GUIDE,
  MATURITY_LEVEL_UP_STEPS,
} = await import('./farm-integration-maturity.js');

function sampleFarm(
  overrides: Partial<ProjectIntegrationMaturity> = {},
): ProjectIntegrationMaturity {
  return {
    project: 'farmslot-farm',
    level: 4,
    levelLabel: 'L4 Retros',
    boundSlots: 2,
    enabledSlots: 2,
    localCheckoutsInspected: 1,
    summary: { ready: 5, partial: 1, missing: 0, unknown: 0 },
    checks: [
      {
        id: 'hooks-slots',
        label: 'Hooks & Slots',
        shortLabel: 'Hooks',
        targetLevel: 1,
        status: 'ready',
        summary: 'Pack valid, 2 slot(s), core hooks ready',
        present: ['project.json valid', '2 bound slot(s)'],
        missing: [],
      },
      {
        id: 'recipes',
        label: 'Executable Recipes',
        shortLabel: 'Recipes',
        targetLevel: 2,
        status: 'ready',
        summary: 'Manifest, doctor, runner hooks, and recipes configured',
        present: ['recipe_run'],
        missing: [],
      },
      {
        id: 'templates-gate',
        label: 'Templates & Gate',
        shortLabel: 'Templates',
        targetLevel: 3,
        status: 'ready',
        summary: 'Catalog, defaults, signal, and acceptance gate active',
        present: ['worker_terminal.requireSignal', 'acceptance.require'],
        missing: [],
      },
      {
        id: 'debrief-retros',
        label: 'Debrief / Retros',
        shortLabel: 'Debrief',
        targetLevel: 4,
        status: 'ready',
        summary: 'Prompt verified and postRunDebrief enabled on dev, fix-bug',
        present: ['debrief.prompt_file (templates/debrief.md)'],
        missing: [],
      },
      {
        id: 'learnings',
        label: 'Learnings v1',
        shortLabel: 'Learnings v1',
        targetLevel: 5,
        status: 'partial',
        summary: 'Templates instruct # Learnings v1, missing vars.knowledge_destination',
        present: ['# Learnings v1 in templates (3/3)'],
        missing: ['vars.knowledge_destination'],
      },
      {
        id: 'skills-docs',
        label: 'Repo Docs & Skills',
        shortLabel: 'Docs/Skills',
        targetLevel: 5,
        optional: true,
        status: 'unknown',
        summary: 'Remote-only checkout (skipped on gateway host)',
        present: [],
        missing: [],
        detail: 'Bound slots are on remote hosts.',
      },
    ],
    nextSteps: ['Complete L5 learnings loop: configure vars.knowledge_destination.'],
    ...overrides,
  };
}

test('buildFarmMaturityCopilotPrompt references project-adopt, gaps, and sanitizes secrets', () => {
  const farm = sampleFarm({
    packError: 'token=ghp_1234567890abcdef123456 failed',
  });
  const prompt = buildFarmMaturityCopilotPrompt(farm);
  assert.match(prompt, /project-adopt/);
  assert.match(prompt, /farmslot-farm/);
  assert.match(prompt, /L4 Retros/);
  assert.match(prompt, /vars\.knowledge_destination/);
  assert.match(prompt, /\[REDACTED\]/);
  assert.doesNotMatch(prompt, /ghp_1234567890abcdef123456/);
});

test('farm-integration-maturity renders badges, capability pills, details toggle, and unsent Co-Pilot handoff', () => {
  const farm = sampleFarm();
  const result: ProjectIntegrationMaturityResult = {
    generatedAt: '2026-12-03T00:00:00.000Z',
    summary: {
      totalProjects: 1,
      byLevel: { L1: 0, L2: 0, L3: 0, L4: 1, L5: 0 },
    },
    projects: [farm],
  };

  const el = new FarmIntegrationMaturity();
  Reflect.set(el, '_result', result);

  gateway.workspaceAccess = 'readonly';
  try {
    const readonlyText = litText(el.render());
    assert.match(readonlyText, /farmslot-farm/);
    assert.match(readonlyText, /L4 Retros/);
    assert.match(readonlyText, /2 slots/);
    assert.match(readonlyText, /Learnings v1/);
    assert.match(readonlyText, /Docs\/Skills/);
    assert.match(readonlyText, /Complete L5 learnings loop/);
    assert.doesNotMatch(readonlyText, /farm-maturity-level-up/);
    assert.doesNotMatch(readonlyText, /farm-maturity-details/);

    // Expand details panel
    Reflect.get(el, '_toggleDetails').call(el, 'farmslot-farm');
    const expandedText = litText(el.render());
    assert.match(expandedText, /farm-maturity-details/);
    assert.match(expandedText, /Missing: vars\.knowledge_destination/);
    assert.match(expandedText, /Bound slots are on remote hosts\./);

    // Enable farm access -> Co-Pilot handoff appears and dispatches unsent draft
    gateway.workspaceAccess = 'farm';
    const farmText = litText(el.render());
    assert.match(farmText, /farm-maturity-level-up/);
    assert.match(farmText, /Level up with Co-Pilot/);

    const events: Array<CustomEvent<CopilotPromptRequestDetail>> = [];
    el.addEventListener('copilot-prompt-request', (event) => {
      events.push(event as CustomEvent<CopilotPromptRequestDetail>);
    });
    Reflect.get(el, '_levelUpWithCopilot').call(el, farm);

    assert.equal(events.length, 1);
    assert.equal(events[0]?.detail.submit, false);
    assert.equal(events[0]?.detail.sourceSurface, 'config-maturity');
    assert.match(events[0]?.detail.prompt ?? '', /project-adopt/);
    assert.match(events[0]?.detail.prompt ?? '', /vars\.knowledge_destination/);
  } finally {
    gateway.workspaceAccess = 'readonly';
  }
});

test('farm-integration-maturity summary level badges reflect the active project filter', () => {
  const l4 = sampleFarm({ project: 'alpha', level: 4, levelLabel: 'L4 Retros' });
  const l5 = sampleFarm({ project: 'beta', level: 5, levelLabel: 'L5 Full Loop' });
  const el = new FarmIntegrationMaturity();
  Reflect.set(el, '_result', {
    generatedAt: '2026-12-03T00:00:00.000Z',
    summary: {
      totalProjects: 2,
      byLevel: { L1: 0, L2: 0, L3: 0, L4: 1, L5: 1 },
    },
    projects: [l4, l5],
  } satisfies ProjectIntegrationMaturityResult);

  el.filterProjects = ['alpha'];
  const filteredText = litText(el.render());
  assert.match(filteredText, /L4: 1/);
  assert.doesNotMatch(filteredText, /L5: 1/);

  Reflect.set(el, '_status', 'stale');
  Reflect.set(el, '_observedAt', Date.parse('2026-12-03T00:00:00.000Z'));
  const staleText = litText(el.render());
  assert.match(staleText, /farm-maturity-stale/);
  assert.match(staleText, /Saved maturity\s+snapshot/);
});

test('MATURITY_LEVEL_GUIDE and CAPABILITY_GUIDE cover all levels and capabilities', () => {
  assert.deepEqual(
    MATURITY_LEVEL_GUIDE.map((entry) => entry.level),
    [1, 2, 3, 4, 5],
  );
  for (const entry of MATURITY_LEVEL_GUIDE) {
    assert.equal(entry.key, `L${entry.level}`);
    assert.ok(entry.title.length > 0);
    assert.ok(entry.whatItMeans.length > 0);
    assert.ok(entry.efficiencyImpact.length > 0);
  }

  for (const id of PROJECT_INTEGRATION_CAPABILITY_IDS) {
    const guide = CAPABILITY_GUIDE[id];
    assert.ok(guide, `missing CAPABILITY_GUIDE entry for ${id}`);
    assert.ok(guide.whatItProvides.length > 0);
    assert.ok(guide.whyItHelps.length > 0);
  }

  assert.equal(MATURITY_LEVEL_UP_STEPS.length, 3);
});

test('formatLevelTooltip and formatCapabilityTooltip include value context and next-level unlock', () => {
  const l3Tooltip = formatLevelTooltip(3);
  assert.match(l3Tooltip, /L3 Templates \(Templates & Gate\)/);
  assert.match(l3Tooltip, /Efficiency:/);
  assert.match(l3Tooltip, /Next \(L4 Retros\):/);

  const l5Tooltip = formatLevelTooltip(5);
  assert.match(l5Tooltip, /L5 Full Loop \(Learnings v1\)/);
  assert.match(l5Tooltip, /Efficiency:/);
  assert.match(l5Tooltip, /Top maturity level reached/);
  assert.doesNotMatch(l5Tooltip, /Next \(/);

  const farm = sampleFarm();
  const learningsCheck = farm.checks.find((check) => check.id === 'learnings');
  assert.ok(learningsCheck);
  const capTooltip = formatCapabilityTooltip(learningsCheck);
  assert.match(capTooltip, /Learnings v1 \(L5\):/);
  assert.match(capTooltip, /Provides:/);
  assert.match(capTooltip, /Why it matters:/);
  assert.match(capTooltip, /Present: # Learnings v1 in templates \(3\/3\)/);
  assert.match(capTooltip, /Missing: vars\.knowledge_destination/);
});

test('farm-integration-maturity toggles the L1–L5 guide table, tutorial, tooltips, and inline efficiency context', () => {
  const farm = sampleFarm();
  const el = new FarmIntegrationMaturity();
  Reflect.set(el, '_result', {
    generatedAt: '2026-12-03T00:00:00.000Z',
    summary: {
      totalProjects: 1,
      byLevel: { L1: 0, L2: 0, L3: 0, L4: 1, L5: 0 },
    },
    projects: [farm],
  } satisfies ProjectIntegrationMaturityResult);

  // Collapsed by default, but tooltips are wired onto summary pills, farm badge, and capability pills
  const initialText = litText(el.render());
  assert.match(initialText, /farm-maturity-toggle-guide/);
  assert.match(initialText, /\? How L1–L5 works/);
  assert.doesNotMatch(initialText, /farm-maturity-guide-table/);
  assert.match(initialText, /Next \(L5 Full Loop\):/);
  assert.match(initialText, /Why it matters:/);

  // Open guide drawer -> renders L1–L5 table, optional Docs/Skills row, and 3-step tutorial
  Reflect.get(el, '_toggleGuide').call(el);
  const openGuideText = litText(el.render());
  assert.match(openGuideText, /Hide guide/);
  assert.match(openGuideText, /farm-maturity-guide/);
  assert.match(openGuideText, /farm-maturity-guide-table/);
  assert.match(openGuideText, /L1 Basic/);
  assert.match(openGuideText, /L2 Recipes/);
  assert.match(openGuideText, /L3 Templates/);
  assert.match(openGuideText, /L4 Retros/);
  assert.match(openGuideText, /L5 Full Loop/);
  assert.match(openGuideText, /farm-maturity-guide-optional-row/);
  assert.match(openGuideText, /Docs\/Skills/);
  assert.match(openGuideText, /farm-maturity-tutorial/);
  assert.match(openGuideText, /Quick tutorial — how to level up a farm/);
  assert.match(openGuideText, /project-adopt/);

  // Close guide drawer again
  Reflect.get(el, '_toggleGuide').call(el);
  const closedGuideText = litText(el.render());
  assert.doesNotMatch(closedGuideText, /farm-maturity-guide-table/);

  // Expand details panel -> shows inline efficiency context for capabilities
  Reflect.get(el, '_toggleDetails').call(el, 'farmslot-farm');
  const detailsText = litText(el.render());
  assert.match(detailsText, /farm-detail-why/);
  assert.match(detailsText, /Why it matters:/);
  assert.match(detailsText, /stops repeating the same mistakes/);
});
