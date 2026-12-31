import assert from 'node:assert/strict';
import test from 'node:test';

import type { ProjectOperation, ProjectPlan, ProjectSourceStatus } from '@farmslot/protocol';

import { applyParams, FRESH_CHOICES } from './import-review.js';
import {
  applyBlockedBy,
  checkText,
  commitText,
  farmUpdates,
  newerOperation,
  newOperationId,
  scriptsToReview,
} from './project-packs-model.js';

const plan: ProjectPlan = {
  planId: 'p1',
  operationId: 'o1',
  kind: 'import',
  pack: { name: 'demo' },
  commits: [],
  projects: [],
  scripts: [
    { when: 'setup', command: 'a.sh', changed: false, files: [] },
    { when: 'preflight', command: 'b.sh', changed: true, files: [] },
  ],
  files: [
    { path: 'projects/demo/project.json', change: 'conflict' },
    { path: 'projects/demo/a.sh', change: 'edit' },
  ],
  blockers: [],
  claimable: [],
  autoUpdateHook: true,
  choices: { autoCheckUpdates: true, allowAutoUpdateHook: false },
  notes: [],
  upToDate: false,
};

test('an operation id is a version 4 UUID and never repeats', () => {
  const ids = Array.from({ length: 50 }, newOperationId);
  for (const id of ids)
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(new Set(ids).size, ids.length);
});

test('one badge entry per outdated pack', () => {
  const status = (
    project: string,
    pack: string | undefined,
    state: 'current' | 'update-available',
  ) =>
    ({
      project,
      kind: 'installed',
      ...(pack ? { pack } : {}),
      check: { state, lastAttemptAt: '2026-01-01T00:00:00Z', remoteShas: {} },
    }) satisfies ProjectSourceStatus;
  const found = farmUpdates([
    status('a', 'one', 'update-available'),
    status('b', 'one', 'update-available'),
    status('c', 'two', 'current'),
    status('d', undefined, 'update-available'),
  ]);
  assert.deepEqual(
    found.map(({ project }) => project),
    ['a'],
  );
});

test('a failed check keeps the age of the last answer', () => {
  const text = checkText(
    {
      project: 'a',
      kind: 'installed',
      check: {
        state: 'current',
        lastCheckedAt: '2026-01-01T00:00:00Z',
        lastAttemptAt: '2026-01-01T03:00:00Z',
        remoteShas: {},
        error: 'offline',
      },
    },
    Date.parse('2026-01-01T03:00:00Z'),
  );
  assert.match(text, /^3 h ago; the last attempt failed: .*could not be reached/);
});

test('a rewritten history is named', () => {
  const commit = { path: '.', url: 'u', from: 'a'.repeat(40), to: 'b'.repeat(40) };
  assert.match(commitText({ ...commit, commits: 1 }), /, 1 commit$/);
  assert.match(commitText({ ...commit, rewritten: true }), /rewritten/);
});

test('every conflict and the scripts need an answer before Import', () => {
  const replace = new Set(['projects/demo/project.json']);
  assert.match(applyBlockedBy(plan, { accepted: true, replace: new Set() }) ?? '', /conflict/);
  assert.match(applyBlockedBy(plan, { accepted: false, replace }) ?? '', /scripts/);
  assert.equal(applyBlockedBy(plan, { accepted: true, replace }), undefined);
  assert.match(
    applyBlockedBy({ ...plan, blockers: ['x'] }, { accepted: true, replace }) ?? '',
    /problem/,
  );
});

test('an import sends only the choices the operator changed', () => {
  const replace = new Set(['projects/demo/project.json', 'projects/other/file']);
  assert.deepEqual(applyParams(plan, { ...FRESH_CHOICES, accepted: true, replace }), {
    step: 'apply',
    operationId: 'o1',
    planId: 'p1',
    acceptScripts: true,
    overwriteLocal: ['projects/demo/project.json'],
    noSetup: false,
    preferences: {},
  });
  const chosen = applyParams(plan, { ...FRESH_CHOICES, allowHook: true });
  assert.deepEqual('preferences' in chosen && chosen.preferences, { allowAutoUpdateHook: true });
  assert.equal('preferences' in applyParams({ ...plan, kind: 'update' }, FRESH_CHOICES), false);
});

test('an update shows only changed scripts', () => {
  assert.equal(scriptsToReview(plan).length, 2);
  assert.deepEqual(
    scriptsToReview({ ...plan, kind: 'update' }).map(({ command }) => command),
    ['b.sh'],
  );
});

test('an older answer never replaces a newer one of the same operation', () => {
  const at = (updatedAt: string, operationId = 'o1'): ProjectOperation => ({
    operationId,
    kind: 'import',
    state: 'planning',
    source: {},
    steps: [],
    startedAt: updatedAt,
    updatedAt,
  });
  const newer = at('2026-01-02T00:00:00Z');
  assert.equal(newerOperation(newer, at('2026-01-01T00:00:00Z')), newer);
  assert.equal(newerOperation(newer, at('2026-01-01T00:00:00Z', 'o2')).operationId, 'o2');
});
