import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildCommandPaletteItems,
  clampPaletteActiveIndex,
  type CommandPaletteItem,
  filterCommandPaletteItems,
  isCommandPaletteShortcutKey,
  stepPaletteIndex,
} from './command-palette-model.js';

test('isCommandPaletteShortcutKey matches Cmd+Shift+K on a Mac and Ctrl+Shift+K elsewhere', () => {
  assert.equal(
    isCommandPaletteShortcutKey({ key: 'K', metaKey: true, shiftKey: true }, true),
    true,
  );
  assert.equal(
    isCommandPaletteShortcutKey({ key: 'K', ctrlKey: true, shiftKey: true }, false),
    true,
  );
  assert.equal(
    isCommandPaletteShortcutKey({ key: 'K', ctrlKey: true, shiftKey: true }, true),
    false,
  );
  // Cmd+K is the Command Bar's.
  assert.equal(isCommandPaletteShortcutKey({ key: 'k', metaKey: true }, true), false);
  assert.equal(
    isCommandPaletteShortcutKey({ key: 'K', metaKey: true, shiftKey: true, altKey: true }, true),
    false,
  );
  assert.equal(
    isCommandPaletteShortcutKey({ key: 'P', metaKey: true, shiftKey: true }, true),
    false,
  );
  assert.equal(isCommandPaletteShortcutKey({ key: 'k' }, true), false);
});

test('New Chat Session from an open Chat session starts on the same machine', () => {
  const newChatHref = (
    route: 'native' | 'terminal' | 'copilot' | 'fleet',
    nativeNodeParam: string,
  ) =>
    buildCommandPaletteItems({ route, nativeNodeParam, runs: [], slots: [] }).find(
      (item) => item.id === 'action:new-chat-session',
    )?.href;
  assert.equal(
    newChatHref('native', 'node b'),
    '#terminal?view=new&transport=native&executionNodeId=node%20b',
  );
  assert.equal(newChatHref('native', ''), '#terminal?view=new&transport=native');
  // A Chat opened from Sessions stays on the Sessions route.
  assert.equal(
    newChatHref('terminal', 'macb'),
    '#terminal?view=new&transport=native&executionNodeId=macb',
  );
  assert.equal(
    newChatHref('copilot', 'macb'),
    '#terminal?view=new&transport=native&executionNodeId=macb',
  );
  assert.equal(newChatHref('fleet', 'node-b'), '#terminal?view=new&transport=native');
});

test('New Chat Session from one Chat tiled inline in Sessions starts on its machine', () => {
  const newChatHref = (hash: string) =>
    buildCommandPaletteItems({ route: 'terminal', hash, runs: [], slots: [] }).find(
      (item) => item.id === 'action:new-chat-session',
    )?.href;
  assert.equal(
    newChatHref('#terminal?nativePanes=node%20b%3Asess-1'),
    '#terminal?view=new&transport=native&executionNodeId=node%20b',
  );
  // Two tiled Chats are ambiguous, so the launcher picks the machine.
  assert.equal(
    newChatHref('#terminal?nativePanes=node-a%3As1&nativePanes=node-b%3As2'),
    '#terminal?view=new&transport=native',
  );
  assert.equal(newChatHref('#terminal'), '#terminal?view=new&transport=native');
});

test('buildCommandPaletteItems creates categorized quick actions, nav, active runs, and slots', () => {
  const items = buildCommandPaletteItems({
    route: 'fleet',
    alphaEnabled: false,
    connection: 'connected',
    needsYouCount: 3,
    copilotShortcut: '⌘J',
    runs: [
      {
        id: 'run-done',
        status: 'done',
        project: 'demo',
        ticketOrPr: 'PR #1',
        summary: 'Finished run',
        branch: 'feat/done',
        slotId: null,
        steps: [],
      },
      {
        id: 'run-monitoring',
        status: 'monitoring',
        project: 'farmslot',
        ticketOrPr: 'PR #42',
        summary: 'Add quick steering',
        branch: 'feat/steer',
        slotId: 'slot-alpha',
        steps: [{ name: 'verify', status: 'running', detail: 'Running tests' }],
      },
      {
        id: 'run-blocked',
        status: 'blocked',
        project: 'farmslot',
        ticketOrPr: 'PR #99',
        summary: 'Awaiting gate review',
        branch: 'fix/gate',
        slotId: null,
        steps: [],
      },
    ],
    slots: [
      {
        slot: 'slot-alpha',
        machine: 'mac-node-1',
        project: 'farmslot',
        branch: 'feat/steer',
        lifecycle: 'busy',
        phase: 'working',
        currentTicketOrPr: 'PR #42',
      },
    ],
  });

  const categories = new Set(items.map((item) => item.category));
  assert.deepEqual([...categories], ['Quick Actions', 'Navigation', 'Active Runs', 'Slots']);

  // Quick actions include Co-Pilot, Toggle Co-Pilot Overlay (Cmd+J), chat session entry points,
  // Drops, and Config (duplicate AFK Mode quick action is collapsed into nav:plan).
  const quickActions = items.filter((i) => i.category === 'Quick Actions');
  assert.deepEqual(
    quickActions.map((i) => i.title),
    [
      'Open Co-Pilot',
      'Toggle Co-Pilot Overlay',
      'New Chat Session',
      'Switch Chat Session',
      'Go to Drops',
      'Open Settings',
      'Focus message / terminal input',
      'Focus session search',
      'Keyboard shortcuts (?)',
    ],
  );
  assert.equal(quickActions[0]?.shortcut, undefined);
  assert.equal(quickActions[1]?.shortcut, '⌘J');
  assert.equal(quickActions[1]?.actionId, 'toggle-copilot-overlay');
  assert.equal(quickActions[2]?.href, '#terminal?view=new&transport=native');
  assert.equal(quickActions[3]?.href, '#terminal');
  assert.equal(quickActions[4]?.href, '#drops');
  assert.ok(quickActions[4]?.keywords.includes('clipboard'));
  assert.ok(quickActions[4]?.keywords.includes('clip'));
  const planNav = items.find((i) => i.id === 'nav:plan');
  assert.equal(planNav?.title, 'Plan');
  assert.equal(planNav?.href, '#plan');
  assert.ok(planNav?.keywords.includes('roadmap'));
  assert.ok(planNav?.keywords.includes('backlog'));
  assert.ok(planNav?.keywords.includes('graphs'));
  assert.equal(
    items.filter((i) => i.href === '#plan').length,
    1,
    'Plan should appear once in command palette',
  );
  const dropsNav = items.find((i) => i.id === 'nav:drops');
  assert.equal(dropsNav?.title, 'Drops');
  assert.equal(dropsNav?.href, '#drops');
  assert.ok(dropsNav?.keywords.includes('clipboard'));
  assert.ok(dropsNav?.keywords.includes('clip'));

  // Navigation items lead with Home and keep demoted Co-Pilot and Dispatch routes reachable.
  const navItems = items.filter((i) => i.category === 'Navigation');
  assert.equal(navItems[0]?.id, 'nav:home');
  assert.ok(navItems.some((i) => i.id === 'nav:copilot' && i.href === '#copilot'));
  assert.ok(navItems.some((i) => i.id === 'nav:dispatch' && i.href === '#dispatch'));

  // Alpha routes hidden when alphaEnabled is false
  assert.equal(
    items.some((i) => i.id === 'nav:backlog'),
    false,
  );
  assert.equal(
    items.some((i) => i.id === 'nav:roadmap'),
    false,
  );

  // Needs You carries the pending badge
  const decisions = items.find((i) => i.id === 'nav:decisions');
  assert.equal(decisions?.badge, '3 pending');
  assert.equal(decisions?.badgeTone, 'warn');

  // Active runs exclude terminal 'done' and prioritize 'blocked' before 'monitoring'
  const runItems = items.filter((i) => i.category === 'Active Runs');
  assert.deepEqual(
    runItems.map((r) => r.id),
    ['run:run-blocked', 'run:run-monitoring'],
  );
  assert.equal(runItems[1]?.href, '#slot/slot-alpha');
  assert.equal(runItems[0]?.href, '#run/run-blocked');

  // Slots map to #slot/<slot>
  const slotItems = items.filter((i) => i.category === 'Slots');
  assert.equal(slotItems.length, 1);
  assert.equal(slotItems[0]?.href, '#slot/slot-alpha');
  assert.equal(slotItems[0]?.badge, 'busy');
});

test('buildCommandPaletteItems includes remaining alpha routes without restoring removed planning menus', () => {
  const items = buildCommandPaletteItems({
    route: 'evals',
    alphaEnabled: true,
    runs: [],
    slots: [],
  });
  const evals = items.find((i) => i.id === 'nav:evals');
  assert.ok(evals);
  assert.equal(evals.badge, 'Current');
  assert.equal(
    items.some((i) => i.id === 'nav:backlog'),
    false,
  );
  assert.equal(
    items.some((i) => i.id === 'nav:roadmap'),
    false,
  );
  assert.equal(
    items.some((i) => i.id === 'nav:work-graphs'),
    false,
  );
  assert.equal(filterCommandPaletteItems(items, 'roadmap')[0]?.id, 'nav:plan');
  assert.equal(filterCommandPaletteItems(items, 'backlog')[0]?.id, 'nav:plan');
  assert.equal(filterCommandPaletteItems(items, 'graphs')[0]?.id, 'nav:plan');
});

test('buildCommandPaletteItems hides disabled feature flag quick actions and nav items', () => {
  const items = buildCommandPaletteItems({
    route: 'fleet',
    featureFlags: {
      copilot: false,
      copilotOverlay: false,
      devices: false,
      drops: false,
      alphaFeatures: false,
    },
    runs: [],
    slots: [],
  });
  assert.equal(
    items.some((i) => i.actionId === 'open-copilot'),
    false,
  );
  assert.equal(
    items.some((i) => i.actionId === 'toggle-copilot-overlay'),
    false,
  );
  assert.equal(
    items.some((i) => i.actionId === 'open-drops'),
    false,
  );
  assert.equal(
    items.some((i) => i.id === 'nav:copilot'),
    false,
  );
  assert.equal(
    items.some((i) => i.id === 'nav:devices'),
    false,
  );
  assert.equal(
    items.some((i) => i.id === 'nav:drops'),
    false,
  );
  assert.equal(
    items.some((i) => i.id === 'nav:fleet'),
    true,
  );

  const overlayOnlyOff = buildCommandPaletteItems({
    route: 'fleet',
    featureFlags: {
      copilot: true,
      copilotOverlay: false,
      devices: true,
      drops: true,
      alphaFeatures: false,
    },
    runs: [],
    slots: [],
  });
  assert.equal(
    overlayOnlyOff.some((i) => i.actionId === 'open-copilot'),
    true,
  );
  assert.equal(
    overlayOnlyOff.some((i) => i.actionId === 'toggle-copilot-overlay'),
    false,
  );
});

test('filterCommandPaletteItems ranks prefix > word-boundary > substring and supports multi-token queries', () => {
  const sample: CommandPaletteItem[] = [
    {
      id: 'sub',
      category: 'Navigation',
      title: 'Autoconfig',
      subtitle: 'Nested substring match',
      icon: '~',
      keywords: [],
      href: '#sub',
    },
    {
      id: 'word',
      category: 'Quick Actions',
      title: 'Open Config',
      subtitle: 'Word boundary match',
      icon: '~',
      keywords: [],
      href: '#config',
    },
    {
      id: 'prefix',
      category: 'Navigation',
      title: 'Config',
      subtitle: 'Exact / prefix match',
      icon: '~',
      keywords: [],
      href: '#config',
    },
    {
      id: 'slot-1',
      category: 'Slots',
      title: 'mac-worker-2',
      subtitle: 'mini · farmslot · feat/ux',
      icon: '#',
      keywords: ['mini', 'farmslot', 'slot'],
      href: '#slot/mac-worker-2',
    },
  ];

  // Empty query returns all in original order
  assert.deepEqual(
    filterCommandPaletteItems(sample, '   ').map((i) => i.id),
    ['sub', 'word', 'prefix', 'slot-1'],
  );

  // Prefix/exact > word-boundary > substring
  assert.deepEqual(
    filterCommandPaletteItems(sample, 'conf').map((i) => i.id),
    ['prefix', 'word', 'sub'],
  );

  // Multi-token across title + subtitle/keywords
  assert.deepEqual(
    filterCommandPaletteItems(sample, 'mini worker').map((i) => i.id),
    ['slot-1'],
  );

  // Non-matching token returns empty
  assert.deepEqual(filterCommandPaletteItems(sample, 'mini nonexistent'), []);
});

test('clampPaletteActiveIndex clamps out-of-bounds indices when live list shrinks', () => {
  assert.equal(clampPaletteActiveIndex(0, 0), -1);
  assert.equal(clampPaletteActiveIndex(0, 4), -1);
  assert.equal(clampPaletteActiveIndex(3, 5), 2);
  assert.equal(clampPaletteActiveIndex(3, 3), 2);
  assert.equal(clampPaletteActiveIndex(3, 1), 1);
  assert.equal(clampPaletteActiveIndex(3, -2), 0);
  assert.equal(clampPaletteActiveIndex(3, Number.NaN), 0);
});

test('stepPaletteIndex wraps cleanly across bounds and handles empty lists', () => {
  assert.equal(stepPaletteIndex(0, 0, 1), -1);
  assert.equal(stepPaletteIndex(0, -1, -1), -1);
  assert.equal(stepPaletteIndex(4, 0, 1), 1);
  assert.equal(stepPaletteIndex(4, 3, 1), 0);
  assert.equal(stepPaletteIndex(4, 0, -1), 3);
  assert.equal(stepPaletteIndex(4, -1, 1), 0);
  assert.equal(stepPaletteIndex(4, -1, -1), 3);
});

test('Runs stays in Quick Jump and opens the Sessions run inventory', () => {
  const runs = (route: 'runs' | 'fleet') =>
    buildCommandPaletteItems({ route, runs: [], slots: [] }).find((item) => item.id === 'nav:runs');
  assert.equal(runs('fleet')?.href, '#sessions?kind=run');
  assert.equal(runs('fleet')?.badge, undefined);
  assert.equal(runs('runs')?.badge, 'Current');
});

test('the palette offers input focus, session search and the shortcuts reference on every page', () => {
  for (const route of ['fleet', 'terminal', 'slot'] as const) {
    const items = buildCommandPaletteItems({ route, hash: '', runs: [], slots: [] });
    const titleOf = (actionId: CommandPaletteItem['actionId']) =>
      items.find((item) => item.actionId === actionId)?.title;
    assert.equal(titleOf('focus-input'), 'Focus message / terminal input');
    assert.equal(titleOf('focus-session-search'), 'Focus session search');
    assert.equal(titleOf('show-shortcuts'), 'Keyboard shortcuts (?)');
  }
  const items = buildCommandPaletteItems({ route: 'fleet', runs: [], slots: [] });
  assert.equal(
    filterCommandPaletteItems(items, 'keyboard shortcuts')[0]?.actionId,
    'show-shortcuts',
  );
  assert.equal(filterCommandPaletteItems(items, 'focus message')[0]?.actionId, 'focus-input');
});
