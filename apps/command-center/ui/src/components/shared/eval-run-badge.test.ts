import assert from 'node:assert/strict';
import test from 'node:test';

import type { EvalRunDisplay, RunListRow } from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';
import {
  renderRunDetailSummary,
  renderRunDetailTitle,
} from '../runs/run-detail-title-renderers.js';
import { renderRunRowSummary } from '../runs/run-list-summary-renderers.js';

const display: EvalRunDisplay = {
  caseId: 'app-40348',
  caseLabel: 'acme/app#40348',
  sourceKind: 'merged-pr',
  sourceTitle: 'feat: add Tron to the carousel',
  sourceUrl: 'https://github.com/acme/app/pull/40348',
  jiraKey: 'ASSETS-4452',
  armLibraries: ['core', 'social-ai'],
  blind: true,
  taskSummary: 'Show Tron under Explore.',
};

const product: RunListRow = {
  id: 'run-1',
  familyId: 'run-1',
  lane: 'production',
  flowType: 'dev',
  status: 'done',
  project: 'demo',
  ticketOrPr: 'TEAM-1',
  slotId: null,
  branch: null,
  taskFile: null,
  steps: [],
  decisions: [],
  metrics: { nudgeCount: 0, runner: null, model: null },
  summary: 'Fix the cart',
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};
const trial: RunListRow = {
  ...product,
  lane: 'comparison',
  ticketOrPr: 'EVAL-0123456789AB',
  summary: 'This run is an isolated blind eval task.',
  engineState: { evalExperiment: { display } },
};

test('an eval row leads with the source title, its arm and task, even under a family title', () => {
  for (const showSummary of [true, false]) {
    const text = litText(renderRunRowSummary(trial, 'EVAL', showSummary));
    assert.match(text, /feat: add Tron to the carousel/);
    assert.match(text, /BLIND[\s\S]*core \+ social-ai[\s\S]*acme\/app#40348[\s\S]*ASSETS-4452/);
    assert.match(text, /Show Tron under Explore\./);
    assert.doesNotMatch(text, /isolated blind eval task/);
  }
});

test('eval detail links the source and keeps the opaque id second', () => {
  assert.match(litText(renderRunDetailTitle(trial, null)), /feat: add Tron to the carousel/);
  const text = litText(renderRunDetailSummary(trial));
  assert.match(text, /href=https:\/\/github\.com\/acme\/app\/pull\/40348/);
  assert.match(text, /eval-run-opaque-id[\s\S]*EVAL-0123456789AB/);
});

test('an exposed trial without an arm shows neither pill', () => {
  const engineState = {
    evalExperiment: { display: { ...display, blind: false, armLibraries: [] } },
  };
  const text = litText(renderRunRowSummary({ ...trial, engineState }, '', true));
  assert.doesNotMatch(text, /eval-run-blind|eval-run-arm|BLIND/);
});

test('other runs keep their ticket heading and summary', () => {
  const title = litText(renderRunDetailTitle(product, 'https://jira.example/browse/TEAM-1'));
  assert.match(title, /href=https:\/\/jira\.example\/browse\/TEAM-1[\s\S]*TEAM-1/);
  assert.match(litText(renderRunDetailSummary(product)), /Fix the cart/);
  assert.match(litText(renderRunRowSummary(product, '', true)), /Fix the cart/);
  assert.equal(renderRunRowSummary(product, '', false), undefined);
});
