import assert from 'node:assert/strict';
import test from 'node:test';

import type { WorkbenchEntityDetail, WorkbenchRecord } from '@farmslot/protocol';

import { inspectorPaneLines } from './workbench-inspector';

const since = '2026-12-18T10:00:00.000Z';
const lease = (claimId: string, label: string) => ({
  claimId,
  label,
  role: 'holder' as const,
  windowState: 'quarantined' as const,
  manual: true,
  since,
});
const record: WorkbenchRecord = {
  key: 'run:r1',
  ref: { entity: 'run', runId: 'r1' },
  archetype: 'run',
  title: 'Run',
  roles: { lead: { childCount: 2, descendantAttention: 1, workGraphId: 'wg' } },
  current: { transport: 'tmux', executionNodeId: 'mini', tmuxSession: 'w1', state: 'active' },
  executionCount: 1,
  links: { prs: [], prCount: 0, ticketCount: 0, runCount: 0, dropCount: 0 },
  tmuxLinkCount: 0,
  attention: { descendantCount: 0 },
  leases: [lease('device:pixel', 'Pixel'), lease('cdp', 'Browser')],
  leasesOverflow: false,
  layers: {
    passive: { failingChecks: 0 },
    task: { completedSteps: 1, totalSteps: 20, acProven: 0, acTotal: 2, observedAt: since },
    run: { runId: 'r1', status: 'human-gating', stage: 'review', gate: 'pr' },
  },
  updatedAt: since,
  revision: 'r',
};
const detail: WorkbenchEntityDetail = {
  leases: record.leases,
  executions: [],
  children: [],
  checklist: {
    completedSteps: 1,
    totalSteps: 20,
    items: Array.from({ length: 20 }, (_, i) => ({ id: `${i}`, text: `s${i}`, checked: i === 0 })),
  },
  acLedger: { proven: 1, total: 2, items: [{ id: 'AC-1', text: 'works', status: 'proven' }] },
  diffSummary: { files: 2, added: 5, removed: 1, observedAt: since },
  prs: [{ host: 'github.com', repo: 'o/r', number: 7, url: 'https://x', ci: 'pass' }],
};

test('each attached layer reads as a few lines, from the row until its detail arrives', () => {
  const lines = (pane: Parameters<typeof inspectorPaneLines>[0], from = detail) =>
    inspectorPaneLines(pane, record, from);
  assert.deepEqual(inspectorPaneLines('terminal', record, undefined), ['active · mini · w1']);
  assert.deepEqual(lines('pipeline'), ['human-gating · review · gate pr']);
  const checklist = lines('checklist');
  assert.deepEqual(checklist.slice(0, 2), ['1 of 20 steps done', '✓ s0']);
  assert.deepEqual([checklist.length, checklist.at(-1)], [13, '9 more']);
  assert.deepEqual(inspectorPaneLines('ac-ledger', record, undefined), ['0 of 2 criteria proven']);
  assert.deepEqual(lines('ac-ledger'), ['1 of 2 criteria proven', 'proven · AC-1: works']);
  assert.deepEqual(lines('plan'), ['Work graph wg', '2 children, 1 need you']);
  assert.equal(lines('resources').length, 2);
  assert.deepEqual(lines('device'), ['holds Pixel (quarantined)']);
  assert.deepEqual(lines('diff-prs'), ['2 files, +5 -1', 'o/r#7 · checks pass']);
  assert.deepEqual(lines('diff-prs', { ...detail, diffSummary: undefined, prs: [] }), [
    'No diff or pull request',
  ]);
});
