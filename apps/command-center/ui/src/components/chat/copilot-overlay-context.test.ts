import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  addCustomQuickAsk,
  defaultQuickAskConfig,
  toggleBuiltInQuickAskHidden,
} from '@farmslot/protocol';

import { isCopilotOverlayShortcutKey } from '../shared/command-palette-shortcut.js';

import {
  buildCommandCenterOverlayContext,
  formatOverlayPromptWithContext,
  quickAskContextForShellRoute,
  shouldShowCopilotOverlayTrigger,
} from './copilot-overlay-context.js';

test('isCopilotOverlayShortcutKey matches Cmd+Shift+J on a Mac and Ctrl+Shift+J elsewhere', () => {
  assert.equal(
    isCopilotOverlayShortcutKey({ key: 'J', metaKey: true, shiftKey: true }, true),
    true,
  );
  assert.equal(
    isCopilotOverlayShortcutKey({ key: 'J', ctrlKey: true, shiftKey: true }, false),
    true,
  );
  assert.equal(
    isCopilotOverlayShortcutKey({ key: 'J', ctrlKey: true, shiftKey: true }, true),
    false,
  );
  assert.equal(
    isCopilotOverlayShortcutKey({ key: 'J', metaKey: true, shiftKey: true }, false),
    false,
  );
  // Cmd+J is the Command Bar's.
  assert.equal(isCopilotOverlayShortcutKey({ key: 'j', metaKey: true }, true), false);
  assert.equal(
    isCopilotOverlayShortcutKey({ key: 'J', metaKey: true, shiftKey: true, altKey: true }, true),
    false,
  );
  assert.equal(
    isCopilotOverlayShortcutKey({ key: 'K', metaKey: true, shiftKey: true }, true),
    false,
  );
  assert.equal(isCopilotOverlayShortcutKey({ key: 'j' }, true), false);
});

test('shouldShowCopilotOverlayTrigger shows only on farm routes outside full copilot, onboarding, and capture mode', () => {
  assert.equal(shouldShowCopilotOverlayTrigger({ workspaceAccess: 'farm', route: 'fleet' }), true);
  assert.equal(shouldShowCopilotOverlayTrigger({ workspaceAccess: 'farm', route: 'run' }), true);
  assert.equal(
    shouldShowCopilotOverlayTrigger({ workspaceAccess: 'farm', route: 'copilot' }),
    false,
  );
  assert.equal(
    shouldShowCopilotOverlayTrigger({ workspaceAccess: 'farm', route: 'onboarding' }),
    false,
  );
  assert.equal(
    shouldShowCopilotOverlayTrigger({
      workspaceAccess: 'farm',
      route: 'fleet',
      devCaptureMode: true,
    }),
    false,
  );
  assert.equal(
    shouldShowCopilotOverlayTrigger({ workspaceAccess: 'native', route: 'native' }),
    false,
  );
  assert.equal(shouldShowCopilotOverlayTrigger({ workspaceAccess: 'none', route: 'fleet' }), false);
  assert.equal(
    shouldShowCopilotOverlayTrigger({
      workspaceAccess: 'farm',
      route: 'fleet',
      copilotOverlayEnabled: false,
    }),
    false,
  );
});

test('buildCommandCenterOverlayContext derives badges, context headers, links, and configurable quick asks across routes', () => {
  const runCtx = buildCommandCenterOverlayContext({
    route: 'run',
    runParam: 'f1dcbcd4-aaaa-bbbb',
    locationHash: '#run/f1dcbcd4-aaaa-bbbb',
    locationHref: 'http://localhost:5174/#run/f1dcbcd4-aaaa-bbbb',
    quickAskConfig: defaultQuickAskConfig(),
  });
  assert.equal(runCtx.badgeLabel, 'Run f1dcbcd4');
  assert.equal(runCtx.quickAskContext, 'run');
  assert.equal(runCtx.linkHref, 'http://localhost:5174/#run/f1dcbcd4-aaaa-bbbb');
  assert.equal(
    runCtx.contextHeader,
    '[Current screen: Run f1dcbcd4-aaaa-bbbb | Link: http://localhost:5174/#run/f1dcbcd4-aaaa-bbbb]',
  );
  assert.ok(runCtx.quickAsks.length >= 2);
  assert.equal(runCtx.quickAsks[0]?.label, 'Summarize status');

  const slotCtx = buildCommandCenterOverlayContext({
    route: 'slot',
    slotParam: 'macpro-mm-4',
    locationHash: '#slot/macpro-mm-4',
    locationHref: 'http://localhost:5174/#slot/macpro-mm-4',
    quickAskConfig: defaultQuickAskConfig(),
  });
  assert.equal(slotCtx.badgeLabel, 'Slot macpro-mm-4');
  assert.equal(slotCtx.quickAskContext, 'slot');
  assert.equal(slotCtx.quickAsks[0]?.label, 'Check slot health');

  const fleetCtx = buildCommandCenterOverlayContext({
    route: 'fleet',
    globalFilters: { machines: ['macpro'], projects: [] },
    locationHash: '#fleet',
    quickAskConfig: defaultQuickAskConfig(),
  });
  assert.equal(fleetCtx.badgeLabel, 'Fleet · macpro');
  assert.equal(fleetCtx.quickAskContext, 'fleet');
  assert.equal(fleetCtx.quickAsks[0]?.label, "What's blocked?");

  const dropsCtx = buildCommandCenterOverlayContext({
    route: 'drops',
    locationHash: '#drops',
    quickAskConfig: defaultQuickAskConfig(),
  });
  assert.equal(dropsCtx.badgeLabel, 'Drops');
  assert.equal(dropsCtx.quickAskContext, 'drops');
  assert.equal(dropsCtx.quickAsks[0]?.label, 'Explain this drop');

  const prsCtx = buildCommandCenterOverlayContext({
    route: 'prs',
    locationHash: '#prs?pr=48322',
    quickAskConfig: defaultQuickAskConfig(),
  });
  assert.equal(prsCtx.badgeLabel, 'PR #48322');
  assert.equal(prsCtx.quickAskContext, 'pr');
  assert.equal(prsCtx.quickAsks[0]?.label, 'Check CI & blockers');

  const decisionsCtx = buildCommandCenterOverlayContext({
    route: 'decisions',
    decisionGateParam: 'gate-abcdef1234',
    locationHash: '#decisions?gate=gate-abcdef1234',
    quickAskConfig: defaultQuickAskConfig(),
  });
  assert.equal(decisionsCtx.badgeLabel, 'Decision gate-abc');
  const needsYouCtx = buildCommandCenterOverlayContext({
    route: 'decisions',
    locationHash: '#decisions',
    quickAskConfig: defaultQuickAskConfig(),
  });
  assert.equal(needsYouCtx.badgeLabel, 'Needs You');
  assert.equal(needsYouCtx.screenSummary, 'Needs You queue');
  assert.equal(decisionsCtx.quickAskContext, 'decision');
  assert.equal(decisionsCtx.quickAsks[0]?.label, 'Review risk & recommend');

  const configCtx = buildCommandCenterOverlayContext({
    route: 'config',
    configParam: 'machines',
    locationHash: '#config/machines',
    quickAskConfig: defaultQuickAskConfig(),
  });
  assert.equal(configCtx.badgeLabel, 'Settings · machines');
  assert.equal(configCtx.quickAskContext, 'copilot');
});

test('buildCommandCenterOverlayContext reflects custom and hidden Quick Asks', () => {
  let config = defaultQuickAskConfig();
  config = toggleBuiltInQuickAskHidden(config, 'drops-explain', true);
  config = addCustomQuickAsk(config, {
    label: 'Extract action items',
    prompt: 'Extract concise action items from this drop.',
    contexts: ['drops'],
  });
  const dropsCtx = buildCommandCenterOverlayContext({
    route: 'drops',
    locationHash: '#drops',
    quickAskConfig: config,
  });
  assert.equal(
    dropsCtx.quickAsks.some((item) => item.id === 'drops-explain'),
    false,
  );
  assert.equal(
    dropsCtx.quickAsks.some((item) => item.label === 'Extract action items'),
    true,
  );
  assert.equal(quickAskContextForShellRoute('terminal'), 'terminal');
  assert.equal(quickAskContextForShellRoute('native'), 'session');
});

test('formatOverlayPromptWithContext prepends context once and respects exclude toggle', () => {
  const ctx = buildCommandCenterOverlayContext({
    route: 'slot',
    slotParam: 'macpro-mm-4',
    locationHref: 'http://localhost:5174/#slot/macpro-mm-4',
    quickAskConfig: defaultQuickAskConfig(),
  });

  const formatted = formatOverlayPromptWithContext('Summarize status', ctx, true);
  assert.equal(
    formatted,
    '[Current screen: Slot macpro-mm-4 | Link: http://localhost:5174/#slot/macpro-mm-4]\n\nSummarize status',
  );
  assert.equal(formatOverlayPromptWithContext(formatted, ctx, true), formatted);
  assert.equal(formatOverlayPromptWithContext('Summarize status', ctx, false), 'Summarize status');
  assert.equal(formatOverlayPromptWithContext('   ', ctx, true), '');
});
