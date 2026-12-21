import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { RunListRow, SlotStatus, SlotWorkspace } from '@farmslot/protocol';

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

test('a disabled slot with unprobed parkedWork does not render Parked work unknown', () => {
  const text = cardText(idleSlot({ enabled: false, lifecycle: 'disabled', parkedWork: undefined }));
  assert.doesNotMatch(text, /Parked work unknown/i);
});

test('a ready slot whose parked work was never probed stays quiet', () => {
  const text = cardText(idleSlot({ parkedWork: undefined }));
  assert.doesNotMatch(text, /Parked work unknown|parked snapshot/i);
  const probed = cardText(idleSlot({ parkedWork: { count: 2, latestRef: 'r', latestAt: null } }));
  assert.match(probed, /2 parked snapshots/);
});

test('a disabled slot names why it is disabled', () => {
  const card = (slot: SlotStatus, nodeOnline = true) => {
    const element = new SlotCard();
    element.slotData = slot;
    element.nodeOnline = nodeOnline;
    return litText(element.render()).replace(/\s+/g, ' ');
  };
  const poolOff = card(idleSlot({ enabled: false, lifecycle: 'disabled' }));
  assert.match(poolOff, /data-testid="slot-disabled-reason" title=Turned off in the pool config/);
  assert.match(poolOff, /auto-fit/);
  assert.match(poolOff, /Config -> pool settings/);
  assert.match(poolOff, />off in pool</);
  assert.match(
    card(idleSlot({ enabled: true, lifecycle: 'disabled' })),
    /title=Disabled in pool config \(for example pool mode: disabled\)\. >disabled in pool</,
  );
  assert.match(
    card(idleSlot({ enabled: true, lifecycle: 'disabled', repoBlocker: 'volume not mounted' })),
    /title=volume not mounted >repo blocked</,
  );
  assert.match(card(idleSlot({ enabled: true, lifecycle: 'disabled' }), false), />node offline</);
  assert.doesNotMatch(card(idleSlot()), /slot-disabled-reason/);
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

test('machine-group list view scrolls wide slot tables inside the card instead of overflowing', async () => {
  const [{ MachineGroup }, { fleetCanvasStyles }] = await Promise.all([
    import('./machine-group.js'),
    import('./fleet-canvas-styles.js'),
  ]);
  const groupCss = (
    Array.isArray(MachineGroup.styles) ? MachineGroup.styles : [MachineGroup.styles]
  )
    .map((sheet) => String(sheet))
    .join('');
  const hostRule = groupCss.match(/:host\s*\{([^}]*)\}/)?.[1] ?? '';
  const cardRule = groupCss.match(/\.group\s*\{([^}]*)\}/)?.[1] ?? '';
  const scrollRule = groupCss.match(/\.slot-table-scroll\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.ok(hostRule.includes('min-width: 0'), ':host needs min-width: 0');
  assert.ok(cardRule.includes('min-width: 0'), '.group needs min-width: 0');
  for (const declaration of ['max-width: 100%', 'overflow-x: auto']) {
    assert.ok(scrollRule.includes(declaration), `.slot-table-scroll needs ${declaration}`);
  }

  const canvasCss = String(fleetCanvasStyles);
  const canvasHostRule = canvasCss.match(/:host\s*\{([^}]*)\}/)?.[1] ?? '';
  const canvasRule = canvasCss.match(/\.canvas\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.ok(canvasHostRule.includes('min-width: 0'), 'fleet-canvas :host needs min-width: 0');
  assert.ok(canvasRule.includes('min-width: 0'), 'fleet-canvas .canvas needs min-width: 0');

  const group = new MachineGroup();
  group.machine = 'runner-a';
  group.viewMode = 'list';
  group.onlineMachines = new Set(['runner-a']);
  group.slots = [idleSlot({ slot: 'runner-a-1' })];
  const rendered = litText(group.render());
  assert.match(rendered, /<div class="slot-table-scroll">[\s\S]*<table class="slot-table">/);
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

test('slot-card shows New session strictly on unused ready slots and never on busy, held, blocked, or disabled slots', () => {
  // Unused ready slot -> shows New session
  const readyText = cardText(idleSlot());
  assert.match(readyText, /slot-new-session/);
  assert.match(readyText, /New session/);

  const disallowed: Array<[string, SlotStatus]> = [
    ['busy', idleSlot({ lifecycle: 'busy', phase: 'working', currentRunId: 'run-1' })],
    ['held (ci-watch)', idleSlot({ lifecycle: 'held', phase: 'ci-watch' })],
    ['manual lifecycle', idleSlot({ lifecycle: 'manual' })],
    ['disabled', idleSlot({ lifecycle: 'disabled', enabled: false })],
    ['ready but enabled=false', idleSlot({ lifecycle: 'ready', enabled: false })],
    ['ready with currentRunId', idleSlot({ lifecycle: 'ready', currentRunId: 'run-2' })],
    ['ready with working agent', idleSlot({ lifecycle: 'ready', agent: 'working' })],
    [
      'ready but blocked (SSH FAIL)',
      idleSlot({
        lifecycle: 'ready',
        health: { ssh: 'FAIL', device: '-', devserver: '-', cdp: '-', fixtures: 'OK' },
      }),
    ],
    ['ready with repoBlocker', idleSlot({ lifecycle: 'ready', repoBlocker: 'dirty worktree' })],
    [
      'manually reserved',
      idleSlot({
        lifecycle: 'held',
        manualReservation: {
          sessionId: 'sess-manual-1',
          executionNodeId: 'local',
          claimedAt: '2026-12-07T09:00:00.000Z',
        },
      }),
    ],
  ];

  for (const [label, slot] of disallowed) {
    assert.doesNotMatch(
      cardText(slot),
      /slot-new-session/,
      `New session must not render for ${label}`,
    );
  }
});

test('slot-card renders Manual badge, Open session, and Release actions for manually reserved slots', () => {
  const reserved = idleSlot({
    lifecycle: 'held',
    phase: null,
    manualReservation: {
      sessionId: 'sess-manual-abcdef12',
      executionNodeId: 'local',
      claimedAt: '2026-12-07T09:00:00.000Z',
      note: 'debugging test',
    },
  });
  const text = cardText(reserved);
  assert.match(text, /slot-manual-badge/);
  assert.match(text, /Manual · sess-man…/);
  assert.match(text, /slot-open-session/);
  assert.match(text, /Open session/);
  assert.match(text, /slot-release-manual/);
  assert.match(text, /Release/);
  assert.doesNotMatch(text, /slot-new-session/);
});

test('machine-group list view surfaces New session on ready slots and Manual actions on reserved slots', async () => {
  const { MachineGroup } = await import('./machine-group.js');
  const group = new MachineGroup();
  group.machine = 'runner-a';
  group.viewMode = 'list';
  group.onlineMachines = new Set(['runner-a']);
  group.slots = [
    idleSlot({ slot: 'runner-a-1' }),
    idleSlot({
      slot: 'runner-a-2',
      lifecycle: 'held',
      manualReservation: {
        sessionId: 'sess-row-9',
        executionNodeId: 'runner-a',
        claimedAt: '2026-12-07T09:00:00.000Z',
      },
    }),
  ];
  const rendered = litText(group.render()).replace(/\s+/g, ' ');
  assert.match(rendered, /slot-new-session/);
  assert.match(rendered, /slot-manual-badge/);
  assert.match(rendered, /Manual · sess-row-9/);
  assert.match(rendered, /slot-open-session/);
  assert.match(rendered, /slot-release-manual/);
});

test('slot-manual-session-modal mounts unified-session-launcher and falls back cleanly for unknown runners', async () => {
  const { SlotManualSessionModal } = await import('./slot-manual-session-modal.js');
  const { UnifiedSessionLauncher } = await import('../shared/unified-session-launcher.js');
  class TestModal extends SlotManualSessionModal {
    sync(): void {
      this.willUpdate();
    }
  }
  class TestLauncher extends UnifiedSessionLauncher {
    sync(): void {
      this.willUpdate();
    }
  }
  const slot = idleSlot({
    slot: 'runner-a-scripted',
    runner: 'scripted',
    model: 'scripted-v1',
  });
  const modal = new TestModal();
  modal.launchSlot = slot;
  modal.sync();
  const rendered = litText(modal.render()).replace(/\s+/g, ' ');
  assert.match(rendered, /New session on runner-a-scripted/);
  assert.match(rendered, /unified-session-launcher/);

  const launcher = new TestLauncher();
  launcher.target = { kind: 'slot', slot };
  launcher.sync();
  const launcherRendered = litText(launcher.render()).replace(/\s+/g, ' ');
  assert.match(launcherRendered, /Freeform Chat/);
  assert.match(launcherRendered, /Run Flow/);
  assert.match(launcherRendered, /review-dispatch-picker/);
});

// The gateway reports config and pool errors on rows that still read enabled and ready.
const gatewayErrorRows = [
  idleSlot({ slot: 'runner-a-1', configError: 'pool JSON parse failed' }),
  idleSlot({ slot: 'runner-a-2', missingFromPool: true }),
];

test('enabled ready rows with a config error or missing pool entry show their reason on cards', () => {
  const [configRow, missingRow] = gatewayErrorRows.map((slot) => {
    const element = new SlotCard();
    element.slotData = slot;
    element.nodeOnline = true;
    return litText(element.render()).replace(/\s+/g, ' ');
  });
  assert.match(configRow ?? '', /title=pool JSON parse failed >config error</);
  assert.match(
    missingRow ?? '',
    /title=This slot id no longer resolves in the pool config\. >not in pool</,
  );
});

test('enabled ready rows with a config error or missing pool entry show their reason in the table', async () => {
  const { MachineGroup } = await import('./machine-group.js');
  const group = new MachineGroup();
  group.machine = 'runner-a';
  group.viewMode = 'list';
  group.onlineMachines = new Set(['runner-a']);
  group.slots = gatewayErrorRows;
  const rendered = litText(group.render()).replace(/\s+/g, ' ');
  assert.match(rendered, /title=pool JSON parse failed >config error</);
  assert.match(rendered, />not in pool</);
});

test('the run family link takes its color from the stylesheet, so hover can change it', () => {
  const now = '2026-12-21T00:00:00.000Z';
  const run: RunListRow = {
    id: 'run-1',
    familyId: 'family-1',
    lane: 'production',
    flowType: 'review-pr',
    status: 'monitoring',
    project: 'demo',
    ticketOrPr: 'PR-1',
    slotId: 'runner-a-1',
    branch: 'main',
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, runner: 'codex', model: 'gpt-5', durationMs: 0 },
    createdAt: now,
    updatedAt: now,
  };
  const card = new SlotCard();
  card.slotData = idleSlot({ lifecycle: 'busy', currentRunId: run.id });
  card.linkedRun = run;
  const link = litText(card.render()).match(/<a\b[^>]*?class="run-family-link"[^>]*/)?.[0];
  assert.ok(link, 'family link rendered');
  assert.doesNotMatch(link, /\sstyle=/);
});
