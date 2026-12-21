import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import {
  defaultFeatureFlags,
  type NativeSessionInfo,
  type PendingDecision,
  type RunListRow,
} from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

mock.module('../../gateway-client.js', {
  namedExports: {
    gateway: {
      authError: null,
      authCredentialKind: 'none',
      connectionState: 'disconnected',
      connect: () => undefined,
      disconnect: () => undefined,
      on: () => () => undefined,
      request: async () => ({}),
    },
  },
});

const { shellActivityForHost, shellNeedsYouCount } = await import('./activity-bar.js');
const { quickActionItems } = await import('./quick-actions-model.js');
const { renderQuickActionsLauncher } = await import('./quick-actions-renderers.js');
const { buildNavigationItems } = await import('../shared/command-palette-navigation.js');

const at = (minute: number) => new Date(Date.UTC(2026, 11, 20, 10, minute)).toISOString();

const gate: PendingDecision = {
  id: 'gate',
  type: 'engine_human_gate',
  slotId: null,
  title: 'gate',
  description: '',
  context: {},
  actions: [],
  createdAt: at(1),
  runMeta: { runId: 'r1', flowType: 'dev', ticketOrPr: 'DEMO-1' },
};
const retrospective: PendingDecision = { ...gate, id: 'retro', type: 'retrospective' };
delete retrospective.runMeta;

function run(id: string, decisions: PendingDecision[]) {
  return {
    id,
    familyId: id,
    lane: 'production',
    flowType: 'dev',
    status: 'human-gating',
    project: 'shop',
    ticketOrPr: 'DEMO-1',
    summary: `Run ${id}`,
    branch: `feat/${id}`,
    taskFile: null,
    slotId: null,
    steps: [],
    decisions,
    createdAt: at(0),
    updatedAt: at(0),
    metrics: { nudgeCount: 0, model: 'sonnet', runner: 'claude' },
  } as RunListRow;
}

const chat = {
  id: 'chat-1',
  executionNodeId: 'mac-1',
  cwd: '/work/shop',
  state: 'waiting',
  name: 'chat',
  pendingRequestSince: at(0),
} as NativeSessionInfo;

test('the activity bar, ✦ FAB, Quick Actions, and Command Palette show one Needs You count', () => {
  const host = {
    pinnedNativeSessionsByKey: new Map([['mac-1:chat-1', chat]]),
    pinnedCopilotSession: null,
    globalFilters: { projects: [], machines: [] },
    fleetSlots: [],
    quickActionsOpen: false,
    needsYouCount: 0,
  };
  // A waiting chat, the gate (its run r1 counts once), and gated run r2; the retrospective is
  // background review, so 3 although 2 decisions are open.
  const activeRuns = [run('r1', [gate]), run('r2', [])];
  host.needsYouCount = shellNeedsYouCount(host, [gate, retrospective], activeRuns);
  assert.equal(host.needsYouCount, 3);

  assert.equal(shellActivityForHost(host, activeRuns).needsYou, 3);
  // The launcher reads only these host fields while closed.
  const fab = litText(renderQuickActionsLauncher(host as never));
  assert.match(fab, /data-testid="quick-actions-pending">3</);
  const quick = quickActionItems({
    featureFlags: defaultFeatureFlags(),
    needsYouCount: host.needsYouCount,
    copilotOverlayAvailable: false,
  });
  assert.equal(quick.find((item) => item.id === 'decisions')?.badge, 3);
  const palette = buildNavigationItems(
    { route: 'fleet', runs: [], slots: [], needsYouCount: host.needsYouCount },
    defaultFeatureFlags(),
  );
  const needsYou = palette.find((item) => item.id === 'nav:decisions');
  assert.deepEqual([needsYou?.title, needsYou?.badge], ['Needs You', '3 pending']);
});
