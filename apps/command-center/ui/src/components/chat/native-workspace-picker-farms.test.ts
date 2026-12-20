import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { NativeSessionCatalogResult, RunListRow, SlotStatus } from '@farmslot/protocol';
import { type NativeLaunchChoice, nativeLaunchChoices } from '@farmslot/review-dispatch';

import {
  autoPickTitle,
  buildFarmWorkspaceView,
  buildSlotOccupancy,
  countNodePillsForFarm,
  extractNativeFarmPills,
  pickBestSlotForFarm,
  type PickerSession,
  sessionListVouches,
} from './native-workspace-picker-farms.js';
import {
  extractNativePickerNodes,
  resolveNativeNodeSelectionState,
} from './native-workspace-picker-model.js';

const NODES = ['biggy', 'macpro'];

/** `node/farm-n` per slot, plus one home directory that belongs to no farm. */
function catalogOf(slots: string[], nodes = NODES): NativeSessionCatalogResult {
  return {
    runners: [],
    executionNodes: nodes.map((id) => ({
      executionNodeId: id,
      label: id,
      homeDirectory: '/Users/dev',
    })),
    contexts: [
      { executionNodeId: nodes[0], cwd: '/Users/dev', label: 'Home directory' },
      ...slots.map((entry) => {
        const [executionNodeId, slotId] = entry.split('/');
        return {
          executionNodeId,
          cwd: `/work/${slotId}`,
          label: slotId,
          slotId,
          project: slotId.replace(/-\d+$/, ''),
        };
      }),
    ],
  };
}

const SLOTS = [
  'biggy/wallet-1',
  'biggy/wallet-2',
  'biggy/wallet-10',
  'macpro/wallet-20',
  'biggy/docs-1',
  'macpro/docs-2',
  'macpro/site-1',
];

function slot(id: string, overrides: Partial<SlotStatus> = {}): SlotStatus {
  return {
    slot: id,
    machine: 'biggy',
    platform: 'cli',
    project: id.replace(/-\d+$/, ''),
    health: { ssh: 'OK', device: '-', devserver: '-', cdp: '-', fixtures: '-' },
    branch: 'main',
    agent: 'idle',
    enabled: true,
    dispatchable: true,
    lifecycle: 'ready',
    phase: null,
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
    ...overrides,
  };
}

function run(slotId: string, overrides: Partial<RunListRow> = {}): RunListRow {
  return {
    id: `run-${slotId}`,
    familyId: 'family',
    lane: 'production',
    flowType: 'dev',
    status: 'monitoring',
    project: 'wallet',
    ticketOrPr: 'T-1',
    slotId,
    branch: 'feat/t-1',
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { runner: 'codex', model: 'm', nudgeCount: 0 },
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

const chat = (node: string, slotId: string, state: PickerSession['state'] = 'idle') => ({
  executionNodeId: node,
  cwd: `/work/${slotId}`,
  state,
});

const choicesOf = (catalog: NativeSessionCatalogResult) =>
  nativeLaunchChoices(catalog, { projects: [], machines: [] });

interface Fleet {
  slotIds?: string[];
  fleet?: SlotStatus[];
  sessions?: PickerSession[];
  runs?: RunListRow[];
  nodes?: string[];
  sessionsKnown?: boolean;
}

function occupancyOf(input: Fleet) {
  const { slotIds = SLOTS, fleet, sessions = [], runs, nodes, sessionsKnown = true } = input;
  const catalog = catalogOf(slotIds, nodes);
  const choices = choicesOf(catalog);
  const occupancy = buildSlotOccupancy({
    choices,
    sessions,
    sessionsKnown,
    runs,
    slots: fleet ?? slotIds.map((entry) => slot(entry.split('/')[1])),
  });
  return { choices, occupancy };
}

function pick(farm: string, input: Fleet = {}, nodeFilter?: string) {
  const { choices, occupancy } = occupancyOf(input);
  const best = pickBestSlotForFarm(choices, occupancy, farm, nodeFilter);
  return best && `${best.choice.label}: ${autoPickTitle(best)} (${best.occupancy.reason})`;
}

function view(
  options: Fleet & { farm?: string; node?: string; query?: string; down?: string[] } = {},
) {
  const slotIds = options.slotIds ?? SLOTS;
  const catalog = catalogOf(slotIds, options.nodes);
  const choices = choicesOf(catalog);
  const nodes = extractNativePickerNodes(choices, catalog.executionNodes);
  return buildFarmWorkspaceView({
    choices,
    sessions: options.sessions ?? [],
    sessionsKnown: options.sessionsKnown ?? true,
    slots: options.fleet ?? slotIds.map((entry) => slot(entry.split('/')[1])),
    runs: options.runs,
    nodeState: resolveNativeNodeSelectionState(nodes, {
      requestedNodeFilter: options.node ?? 'all',
    }),
    farmFilter: options.farm ?? 'all',
    query: options.query ?? '',
    isUnavailable: (choice) => options.down?.includes(choice.executionNodeId) ?? false,
  });
}

const labels = (choices: NativeLaunchChoice[]) => choices.map((choice) => choice.label);

test('farm pills count workspaces per farm and follow the node filter', () => {
  const choices = choicesOf(catalogOf(SLOTS));
  const pills = (options?: Parameters<typeof extractNativeFarmPills>[1]) =>
    extractNativeFarmPills(choices, options).map((pill) => `${pill.label} ${pill.count}`);

  assert.deepEqual(pills(), ['All farms 8', 'docs 2', 'site 1', 'wallet 4']);
  assert.deepEqual(pills({ nodeFilter: 'biggy' }), ['All farms 5', 'docs 1', 'wallet 3']);
  assert.deepEqual(
    pills({ nodeFilter: 'biggy', farm: 'site' }),
    ['All farms 5', 'docs 1', 'site 0', 'wallet 3'],
    'a selected farm stays visible when the node has none of it',
  );
  assert.deepEqual(extractNativeFarmPills(choicesOf(catalogOf(['biggy/wallet-1']))), []);
});

test('node pills recount for the selected farm', () => {
  const choices = choicesOf(catalogOf(SLOTS));
  const { filterPills } = resolveNativeNodeSelectionState(
    extractNativePickerNodes(choices, catalogOf(SLOTS).executionNodes),
  );
  const counts = (farm: string) =>
    countNodePillsForFarm(filterPills, choices, farm).map((pill) => `${pill.id} ${pill.count}`);
  assert.deepEqual(counts('all'), ['all 8', 'biggy 5', 'macpro 3']);
  assert.deepEqual(counts('wallet'), ['all 4', 'biggy 3', 'macpro 1']);
});

test('farm, node and search filters narrow the list together', () => {
  assert.equal(view().workspaces.length, 8);
  assert.deepEqual(labels(view({ farm: 'docs' }).workspaces), ['docs-1', 'docs-2']);
  assert.deepEqual(labels(view({ farm: 'docs', node: 'macpro' }).workspaces), ['docs-2']);
  assert.deepEqual(labels(view({ farm: 'wallet', query: 'macpro' }).workspaces), ['wallet-20']);
  assert.deepEqual(labels(view({ query: '/work/site' }).workspaces), ['site-1'], 'by cwd');
  assert.deepEqual(labels(view({ query: 'docs' }).workspaces), ['docs-1', 'docs-2'], 'by farm');
  assert.deepEqual(view({ farm: 'docs', query: 'wallet' }).workspaces, []);
  assert.equal(view({ farm: 'gone' }).farm, 'all', 'a farm that left the catalog is dropped');
});

test('auto-pick prefers an idle slot over runs, held, reserved and chatting ones', () => {
  assert.equal(
    pick('wallet', {
      fleet: [
        slot('wallet-1', { lifecycle: 'busy', phase: 'working', currentRunId: 'r' }),
        slot('wallet-2', { lifecycle: 'held', phase: 'pr-watch' }),
        slot('wallet-10'),
        slot('wallet-20', { lifecycle: 'manual' }),
      ],
      sessions: [chat('macpro', 'wallet-20')],
    }),
    'wallet-10: Auto-pick idle slot (idle)',
  );
  assert.equal(
    pick('wallet', { runs: [run('wallet-1')], sessions: [chat('biggy', 'wallet-2')] }, 'biggy'),
    'wallet-10: Auto-pick idle slot (idle)',
    'a run the fleet row has not caught up with still occupies its slot',
  );
  assert.equal(
    pick('wallet', { runs: [run('wallet-1', { status: 'done' })] }, 'biggy'),
    'wallet-1: Auto-pick idle slot (idle)',
    'finished runs do not',
  );
});

test('equal slots go to the node with fewest active sessions, then natural slot order', () => {
  assert.equal(pick('wallet'), 'wallet-1: Auto-pick idle slot (idle)');
  assert.equal(
    pick('wallet', { sessions: [chat('biggy', 'docs-1')] }),
    'wallet-20: Auto-pick idle slot (idle)',
  );
  assert.equal(
    pick('wallet', { sessions: [chat('biggy', 'docs-1', 'closed')] }),
    'wallet-1: Auto-pick idle slot (idle)',
    'closed sessions are no load',
  );
  assert.equal(
    pick('wallet', { sessions: [chat('biggy', 'wallet-1')] }, 'biggy'),
    'wallet-2: Auto-pick idle slot (idle)',
    'wallet-2 sorts before wallet-10',
  );
});

test('a farm with no idle slot offers the least busy one and its reason', () => {
  const busy = {
    fleet: [slot('docs-1', { lifecycle: 'busy', currentRunId: 'r' }), slot('docs-2')],
    sessions: [chat('macpro', 'docs-2', 'running')],
  };
  assert.equal(pick('docs', busy), 'docs-2: Auto-pick least busy slot (1 active chat)');
  assert.equal(pick('docs', busy, 'biggy'), 'docs-1: Auto-pick least busy slot (run active)');
  assert.equal(
    pick('docs', {
      sessions: [chat('biggy', 'docs-1'), chat('biggy', 'docs-1'), chat('macpro', 'docs-2')],
    }),
    'docs-2: Auto-pick least busy slot (1 active chat)',
    'fewest chats first',
  );
  const held = (phase: SlotStatus['phase']) =>
    pick('docs', { fleet: [slot('docs-1', { lifecycle: 'held', phase })] }, 'biggy');
  assert.equal(held('pr-watch'), 'docs-1: Auto-pick least busy slot (held for a PR)');
  assert.equal(held('occupied'), 'docs-1: Auto-pick least busy slot (held by leftover work)');
});

test('a slot the fleet has not reported is never called idle', () => {
  assert.equal(pick('docs', { fleet: [] }), 'docs-1: Auto-pick slot (status unknown)');
  assert.equal(
    pick('docs', { fleet: [slot('docs-2')] }),
    'docs-2: Auto-pick idle slot (idle)',
    'a known idle slot wins',
  );
  assert.equal(
    pick('docs', { fleet: [], runs: [run('docs-1')] }),
    'docs-2: Auto-pick slot (status unknown)',
    'a known run counts before the fleet has loaded',
  );
  assert.equal(
    pick('docs', { sessionsKnown: false }),
    'docs-1: Auto-pick slot (status unknown)',
    'nor is any slot idle before the session list has loaded',
  );
});

test('only a list the gateway confirmed vouches for idle slots, also while it refreshes', () => {
  const sessions = [chat('biggy', 'docs-1')];
  assert.equal(sessionListVouches(false, 'current', []), true);
  assert.equal(sessionListVouches(true, 'refreshing', sessions), true);
  assert.equal(sessionListVouches(false, 'refreshing', sessions), false, 'a saved list');
  assert.equal(sessionListVouches(true, 'refreshing', []), false, 'a list being replaced');
  assert.equal(sessionListVouches(true, 'failed', sessions), false);
});

test('unavailable and disabled slots are never picked', () => {
  const off = slot('docs-1', { enabled: false });
  assert.equal(pick('docs', { fleet: [off, slot('docs-2')] }, 'biggy'), null);
  assert.equal(
    pick('docs', { fleet: [off, slot('docs-2')], sessions: [chat('macpro', 'docs-2')] }),
    'docs-2: Auto-pick least busy slot (1 active chat)',
  );
  const { choices, occupancy } = occupancyOf({});
  const down = choices.map((choice) =>
    choice.executionNodeId === 'biggy' ? { ...choice, unavailableReason: 'Offline' } : choice,
  );
  assert.equal(pickBestSlotForFarm(down, occupancy, 'wallet')?.choice.label, 'wallet-20');
  assert.equal(pickBestSlotForFarm(down, occupancy, 'wallet', 'biggy'), null);
  assert.equal(view({ farm: 'wallet', down: ['biggy'] }).autoPick?.choice.label, 'wallet-20');
  assert.equal(view({ farm: 'wallet', down: NODES }).autoPick, null);
});

test('sessions recorded as local count on the host node that replaces it', () => {
  const slotIds = ['local/wallet-1', 'biggy/wallet-1', 'local/wallet-2', 'biggy/wallet-2'];
  const nodes = ['local', 'biggy'];
  const picked = (node: string) =>
    pick('wallet', { slotIds, nodes, sessions: [chat(node, 'wallet-1')] }, 'biggy');
  assert.equal(picked('local'), 'wallet-2: Auto-pick idle slot (idle)');
  assert.equal(picked('biggy'), 'wallet-2: Auto-pick idle slot (idle)');
  const partly = [...slotIds, 'local/docs-1'];
  assert.equal(
    pick('wallet', { slotIds: partly, nodes, sessions: [chat('local', 'wallet-1')] }, 'biggy'),
    'wallet-2: Auto-pick idle slot (idle)',
    'also when local lists more slots than the host',
  );
  assert.equal(
    pick('docs', { slotIds: partly, nodes, sessions: [chat('biggy', 'docs-1')] }),
    'docs-1: Auto-pick least busy slot (1 active chat)',
    'and for a slot only local lists',
  );
});

test('a chat in a folder inside a checkout occupies that slot only', () => {
  const inside = { ...chat('biggy', 'wallet-1'), cwd: '/work/wallet-1/packages/app' };
  const { choices, occupancy } = occupancyOf({ sessions: [inside] });
  const chats = choices.flatMap((choice) =>
    occupancy.get(choice.key)?.activeSessions ? [choice.label] : [],
  );
  assert.deepEqual(chats, ['wallet-1']);
});

test('auto-pick stands for the selected, the only, or the searched farm', () => {
  const farm = (options: Parameters<typeof view>[0]) => view(options).autoPick?.farm ?? null;
  assert.equal(farm({}), null, 'all farms: nothing to pick for');
  assert.equal(farm({ farm: 'docs' }), 'docs');
  assert.equal(farm({ slotIds: ['biggy/docs-1', 'macpro/docs-2'] }), 'docs');
  assert.equal(farm({ query: 'wal' }), 'wallet');
  const similar = ['biggy/wallet-1', 'biggy/wallet-ios-1'];
  assert.equal(farm({ slotIds: similar, query: 'wall' }), null, 'two farms match');
  assert.equal(farm({ slotIds: similar, query: 'wallet' }), 'wallet', 'exact name');
});

test('a search for particular slots keeps Enter on the match, not the auto-pick', () => {
  assert.equal(view({ farm: 'wallet' }).autoPickFirst, true);
  assert.equal(view({ farm: 'wallet', query: 'WALLET' }).autoPickFirst, true);
  const narrowed = view({ farm: 'wallet', query: 'wallet-1', runs: [run('wallet-1')] });
  assert.equal(narrowed.autoPickFirst, false);
  assert.equal(narrowed.autoPick?.choice.label, 'wallet-10', 'picks only among the matches');
});
