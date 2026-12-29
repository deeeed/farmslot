import assert from 'node:assert/strict';
import test from 'node:test';

import type { EvalSuiteCapSummary, QueueItem } from '@farmslot/protocol';

import { visibleCapGroups } from './plan-cap-groups.js';

const group = (capGroupId: string, queued: number): EvalSuiteCapSummary => ({
  capGroupId,
  cap: 1,
  active: 0,
  dispatching: 0,
  queued,
  total: queued,
});

const cell = (capGroupId: string): QueueItem => ({
  id: capGroupId,
  flowType: 'dev',
  project: 'app',
  ticketOrPr: 'APP-1',
  status: 'queued',
  priority: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
  evalCell: {
    capGroupId,
    cellId: 'cell',
    experimentId: 'experiment',
    experimentManifestPath: '/tmp/manifest.json',
    trialId: 'trial',
    trialStartParams: {},
  },
});

test('a project filter hides groups queued elsewhere and keeps empty paused groups', () => {
  const groups = [group('mine', 2), group('other', 1), group('empty', 0)];
  const names = (filtered: boolean) =>
    visibleCapGroups(groups, [cell('mine')], filtered).map((entry) => entry.capGroupId);
  assert.deepEqual(names(false), ['mine', 'other', 'empty']);
  assert.deepEqual(names(true), ['mine', 'empty']);
});
