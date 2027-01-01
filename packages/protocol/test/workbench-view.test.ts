import assert from 'node:assert/strict';
import test from 'node:test';

import {
  availableInspectorPanes,
  buildWorkbenchGroups,
  chooseWorkbenchFacet,
  chooseWorkbenchKind,
  deviceLeaseOf,
  flattenWorkbenchTree,
  resolveActiveInspectorPane,
  workbenchFacetCountHolds,
  type WorkbenchRecord,
} from '../src/index.js';

function makeRecord(overrides: Partial<WorkbenchRecord>): WorkbenchRecord {
  return {
    key: 'native:local/11111111-1111-4111-8111-111111111111',
    ref: {
      entity: 'native',
      executionNodeId: 'local',
      sessionId: '11111111-1111-4111-8111-111111111111',
    },
    archetype: 'native-chat',
    title: 'Sample',
    roles: {},
    executionCount: 1,
    links: { prs: [], prCount: 0, ticketCount: 0, runCount: 0, dropCount: 0 },
    tmuxLinkCount: 0,
    attention: { descendantCount: 0 },
    leases: [],
    leasesOverflow: false,
    layers: { passive: { failingChecks: 0 } },
    updatedAt: '2026-12-18T10:00:00.000Z',
    revision: 'r1',
    ...overrides,
  };
}

test('buildWorkbenchGroups nests Run.origin runs under their parent chat in hierarchy mode', () => {
  const leadKey = 'native:local/22222222-2222-4222-8222-222222222222' as const;
  const lead = makeRecord({
    key: leadKey,
    ref: {
      entity: 'native',
      executionNodeId: 'local',
      sessionId: '22222222-2222-4222-8222-222222222222',
    },
    archetype: 'lead',
    title: 'Lead',
    roles: { lead: { childCount: 1, descendantAttention: 0 } },
  });
  const childRun = makeRecord({
    key: 'run:r-1',
    ref: { entity: 'run', runId: 'r-1' },
    archetype: 'run',
    title: 'Child Run',
    parentKey: leadKey,
    layers: {
      passive: { failingChecks: 0 },
      run: { runId: 'r-1', status: 'monitoring' },
    },
  });

  const groups = buildWorkbenchGroups([lead, childRun], 'hierarchy');
  const flat = flattenWorkbenchTree(groups[0].nodes);
  assert.equal(flat.length, 2);
  assert.equal(flat[0].record.key, leadKey);
  assert.equal(flat[0].depth, 0);
  assert.equal(flat[1].record.key, 'run:r-1');
  assert.equal(flat[1].depth, 1);
});

test('availableInspectorPanes only exposes attached layers and hides private tabs when foreignRedacted', () => {
  const run = makeRecord({
    key: 'run:r-2',
    ref: { entity: 'run', runId: 'r-2' },
    archetype: 'run',
    current: {
      transport: 'tmux',
      executionNodeId: 'macpro',
      tmuxSession: 'slot-1',
      state: 'active',
    },
    leases: [
      {
        claimId: 'ios-sim-1',
        label: 'ios-sim-1',
        role: 'holder',
        manual: false,
        since: '2026-12-18T10:00:00.000Z',
      },
    ],
    layers: {
      passive: { failingChecks: 0 },
      task: { completedSteps: 1, totalSteps: 2, observedAt: '2026-12-18T10:00:00.000Z' },
      run: { runId: 'r-2', status: 'monitoring' },
    },
  });
  assert.deepEqual(availableInspectorPanes(run), [
    'terminal',
    'pipeline',
    'checklist',
    'ac-ledger',
    'resources',
    'diff-prs',
  ]);
  assert.equal(resolveActiveInspectorPane(run, 'plan'), 'terminal');
  assert.equal(resolveActiveInspectorPane(run, 'pipeline'), 'pipeline');

  const redacted = makeRecord({
    key: 'run:r-foreign',
    ref: { entity: 'run', runId: 'r-foreign' },
    archetype: 'run',
    title: 'another principal',
    foreignRedacted: true,
    leases: [
      {
        claimId: 'ios-sim-1',
        label: 'ios-sim-1',
        role: 'holder',
        manual: false,
        since: '2026-12-18T10:00:00.000Z',
      },
    ],
  });
  assert.deepEqual(availableInspectorPanes(redacted), ['resources']);
  assert.equal(resolveActiveInspectorPane(redacted, 'diff-prs'), 'resources');
});

test('the device pane opens only for a session that holds or queues a device', () => {
  const lease = {
    label: 'Phone',
    role: 'waiter' as const,
    manual: false,
    since: '2026-12-18T10:00:00.000Z',
  };
  const queued = makeRecord({
    leases: [
      { ...lease, claimId: 'browser-profile:shared' },
      { ...lease, claimId: 'device:node-a:ios-simulator:phone' },
    ],
  });
  assert.equal(deviceLeaseOf(queued)?.claimId, 'device:node-a:ios-simulator:phone');
  assert.ok(availableInspectorPanes(queued).includes('device'));
  const browser = makeRecord({ leases: [{ ...lease, claimId: 'browser-profile:shared' }] });
  assert.equal(availableInspectorPanes(browser).includes('device'), false);
  assert.equal(
    availableInspectorPanes({ ...queued, foreignRedacted: true }).includes('device'),
    false,
  );
});

test('workbench filters never land on the run inventory address', () => {
  assert.deepEqual(chooseWorkbenchKind('all', 'run'), { facet: 'runs', kind: 'all' });
  assert.deepEqual(chooseWorkbenchKind('needs-you', 'run'), { facet: 'needs-you', kind: 'run' });
  assert.deepEqual(chooseWorkbenchFacet('all', 'run'), { facet: 'all', kind: 'all' });
  assert.deepEqual(chooseWorkbenchFacet('all', 'native'), { facet: 'all', kind: 'native' });
  assert.equal(workbenchFacetCountHolds('all', 'run'), false, 'All would drop the run kind');
  assert.equal(workbenchFacetCountHolds('runs', 'run'), true);
  assert.equal(workbenchFacetCountHolds('all', 'terminal'), true);
});
