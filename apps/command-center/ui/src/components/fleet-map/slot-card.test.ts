import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { SlotStatus, SlotWorkspace } from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

const gateway: { workspaceAccess?: 'farm' | 'readonly' } = {};
mock.module('../../gateway-client.js', { namedExports: { gateway } });
mock.module('../../state.js', {
  namedExports: { getProjectSlotTrackingConfigs: () => ({}) },
});
const { SlotCard } = await import('./slot-card.js');

function idleSlot(overrides: Partial<SlotStatus> = {}): SlotStatus {
  return {
    slot: 'runner-a-1',
    machine: 'runner-a',
    project: 'demo',
    branch: 'main',
    enabled: true,
    lifecycle: 'ready',
    phase: null,
    currentRunId: '',
    agent: 'idle',
    health: { ssh: 'LOCAL', device: '-', devserver: '-', cdp: '-', fixtures: 'OK' },
    parkedWork: { count: 0, latestRef: null, latestAt: null },
    ...overrides,
  } as SlotStatus;
}

function cardText(slot: SlotStatus): string {
  const card = new SlotCard();
  card.slotData = slot;
  return litText(card.render()).replace(/\s+/g, ' ');
}

test('an idle slot with empty parking and no saved workspace shows no unknown filler', () => {
  const text = cardText(idleSlot());
  assert.match(text, /main/);
  assert.doesNotMatch(text, /unknown|Unowned|Fetch time/i);
});

function observed(overrides: Partial<SlotWorkspace> = {}): SlotWorkspace {
  return {
    epoch: 1,
    currentRunId: null,
    cleanupRunId: null,
    handoffRunId: null,
    branch: 'feat/demo',
    headSha: 'abc',
    dirtyFingerprint: 'fixture-clean',
    recoveryId: null,
    observedAt: new Date().toISOString(),
    localDefaultSha: 'abc',
    defaultFetchedAt: null,
    remoteDefaultSha: null,
    remoteObservedAt: null,
    behind: 4,
    remoteAdvanced: false,
    publication: 'pushed',
    dirtyCount: 0,
    unpublishedCount: 0,
    ...overrides,
  };
}

test('a current workspace observation shows how far the slot is behind main', () => {
  const text = cardText(idleSlot({ branch: 'feat/demo', workspace: observed() }));
  assert.match(text, /feat\/demo/);
  assert.match(text, /4 behind main/);
  assert.doesNotMatch(text, /unknown|Unowned/i);
});

test('an expired or unknown observation shows no distance, as the release review does', () => {
  for (const workspace of [
    observed({ observedAt: '2000-01-01T00:00:00.000Z' }),
    observed({ publication: 'unknown', behind: null }),
  ]) {
    const text = cardText(idleSlot({ branch: 'feat/demo', workspace }));
    assert.doesNotMatch(text, /\d+ behind|unknown/i);
  }
});

test('a slot level with main shows no distance; the release review keeps the zero', () => {
  const level = idleSlot({ workspace: observed({ behind: 0 }) });
  assert.doesNotMatch(cardText(level), /\d+ behind/);
  assert.match(
    cardText(idleSlot({ workspace: observed({ behind: 0, remoteAdvanced: true }) })),
    /0 behind main · remote advanced/,
  );
});

test('the distance line is exactly one line tall and clips, so no data change moves the cards', () => {
  const css = (Array.isArray(SlotCard.styles) ? SlotCard.styles : [SlotCard.styles])
    .map((sheet) => String(sheet))
    .join('');
  const rule = css.match(/\.meta \.behind\s*\{([^}]*)\}/)?.[1] ?? '';
  for (const declaration of [
    'height: 1.5em',
    'white-space: nowrap',
    'overflow: hidden',
    'text-overflow: ellipsis',
  ])
    assert.ok(rule.includes(declaration), `.meta .behind needs ${declaration}`);
  // The full text stays reachable when it clips.
  assert.match(
    cardText(idleSlot({ workspace: observed({ remoteAdvanced: true }) })),
    /title="?4 behind main · remote advanced/,
  );
});

test('cards carry no per-slot release button; the table owns the bulk release', () => {
  assert.doesNotMatch(cardText(idleSlot()), /Release and update to main|Inspect workspace/);
});

test('the table reserves a fixed-width Behind cell that clips', async () => {
  const { MachineGroup } = await import('./machine-group.js');
  const css = (Array.isArray(MachineGroup.styles) ? MachineGroup.styles : [MachineGroup.styles])
    .map((sheet) => String(sheet))
    .join('');
  const rule = css.match(/\.slot-row \.behind-cell\s*\{([^}]*)\}/)?.[1] ?? '';
  for (const declaration of ['display: inline-block', 'width: 16ch', 'overflow: hidden'])
    assert.ok(rule.includes(declaration), `.behind-cell needs ${declaration}`);
});

test('slot-card renders Ask Co-Pilot only for unhealthy slots with farm access', () => {
  const unhealthy = idleSlot({
    health: { ssh: 'FAIL', device: '-', devserver: '-', cdp: 'FAIL', fixtures: 'OK' },
  });
  gateway.workspaceAccess = 'readonly';
  assert.doesNotMatch(cardText(unhealthy), /fleet-ask-copilot/);

  gateway.workspaceAccess = 'farm';
  try {
    assert.doesNotMatch(cardText(idleSlot()), /fleet-ask-copilot/);
    assert.match(cardText(unhealthy), /fleet-ask-copilot/);
    assert.match(cardText(unhealthy), /Ask Co-Pilot/);
  } finally {
    gateway.workspaceAccess = undefined;
  }
});

test('machine-group renders Ask Co-Pilot on yellow, red, or offline machines with farm access', async () => {
  const { MachineGroup } = await import('./machine-group.js');
  gateway.workspaceAccess = 'farm';
  try {
    const healthy = new MachineGroup();
    healthy.machine = 'macpro';
    healthy.slots = [idleSlot({ machine: 'macpro' })];
    healthy.onlineMachines = new Set(['macpro']);
    healthy.machineHealth = { machine: 'macpro', online: true, headroom: 'green' };
    assert.doesNotMatch(litText(healthy.render()), /fleet-ask-copilot/);

    const degraded = new MachineGroup();
    degraded.machine = 'macpro';
    degraded.slots = [idleSlot({ machine: 'macpro' })];
    degraded.onlineMachines = new Set(['macpro']);
    degraded.machineHealth = { machine: 'macpro', online: true, headroom: 'yellow' };
    assert.match(litText(degraded.render()), /fleet-ask-copilot/);

    const offline = new MachineGroup();
    offline.machine = 'mini';
    offline.slots = [idleSlot({ machine: 'mini' })];
    offline.onlineMachines = new Set();
    offline.machineHealth = { machine: 'mini', online: false, headroom: 'red' };
    assert.match(litText(offline.render()), /fleet-ask-copilot/);
  } finally {
    gateway.workspaceAccess = undefined;
  }
});
