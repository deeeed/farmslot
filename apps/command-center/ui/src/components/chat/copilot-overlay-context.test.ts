import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildCommandCenterOverlayContext,
  formatOverlayPromptWithContext,
  isCopilotOverlayShortcutKey,
  shouldShowCopilotOverlayTrigger,
} from './copilot-overlay-context.js';

test('isCopilotOverlayShortcutKey matches Cmd/Ctrl+J without Shift or Alt', () => {
  assert.equal(isCopilotOverlayShortcutKey({ key: 'j', metaKey: true }), true);
  assert.equal(isCopilotOverlayShortcutKey({ key: 'J', ctrlKey: true }), true);
  assert.equal(isCopilotOverlayShortcutKey({ key: 'j', metaKey: true, shiftKey: true }), false);
  assert.equal(isCopilotOverlayShortcutKey({ key: 'j', metaKey: true, altKey: true }), false);
  assert.equal(isCopilotOverlayShortcutKey({ key: 'k', metaKey: true }), false);
  assert.equal(isCopilotOverlayShortcutKey({ key: 'j' }), false);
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

test('buildCommandCenterOverlayContext derives badges, context headers, links, and quick asks across routes', () => {
  const runCtx = buildCommandCenterOverlayContext({
    route: 'run',
    runParam: 'f1dcbcd4-aaaa-bbbb',
    locationHash: '#run/f1dcbcd4-aaaa-bbbb',
    locationHref: 'http://localhost:5174/#run/f1dcbcd4-aaaa-bbbb',
  });
  assert.equal(runCtx.badgeLabel, 'Run f1dcbcd4');
  assert.equal(runCtx.linkHref, 'http://localhost:5174/#run/f1dcbcd4-aaaa-bbbb');
  assert.equal(
    runCtx.contextHeader,
    '[Current screen: Run f1dcbcd4-aaaa-bbbb | Link: http://localhost:5174/#run/f1dcbcd4-aaaa-bbbb]',
  );
  assert.ok(runCtx.quickAsks.length >= 2 && runCtx.quickAsks.length <= 3);

  const slotCtx = buildCommandCenterOverlayContext({
    route: 'slot',
    slotParam: 'macpro-mm-4',
    locationHash: '#slot/macpro-mm-4',
    locationHref: 'http://localhost:5174/#slot/macpro-mm-4',
  });
  assert.equal(slotCtx.badgeLabel, 'Slot macpro-mm-4');

  const fleetCtx = buildCommandCenterOverlayContext({
    route: 'fleet',
    globalFilters: { machines: ['macpro'], projects: [] },
    locationHash: '#fleet',
  });
  assert.equal(fleetCtx.badgeLabel, 'Fleet · macpro');
  assert.equal(fleetCtx.quickAsks[0]?.label, 'What needs attention?');

  const dropsCtx = buildCommandCenterOverlayContext({
    route: 'drops',
    locationHash: '#drops',
  });
  assert.equal(dropsCtx.badgeLabel, 'Drops');
  assert.equal(dropsCtx.quickAsks[0]?.label, 'Explain this drop');

  const prsCtx = buildCommandCenterOverlayContext({
    route: 'prs',
    locationHash: '#prs?pr=48322',
  });
  assert.equal(prsCtx.badgeLabel, 'PR #48322');

  const decisionsCtx = buildCommandCenterOverlayContext({
    route: 'decisions',
    decisionGateParam: 'gate-abcdef1234',
    locationHash: '#decisions?gate=gate-abcdef1234',
  });
  assert.equal(decisionsCtx.badgeLabel, 'Decision gate-abc');
  assert.equal(decisionsCtx.quickAsks[0]?.label, 'Review risk & recommend');

  const configCtx = buildCommandCenterOverlayContext({
    route: 'config',
    configParam: 'machines',
    locationHash: '#config/machines',
  });
  assert.equal(configCtx.badgeLabel, 'Config · machines');
});

test('formatOverlayPromptWithContext prepends context once and respects exclude toggle', () => {
  const ctx = buildCommandCenterOverlayContext({
    route: 'slot',
    slotParam: 'macpro-mm-4',
    locationHref: 'http://localhost:5174/#slot/macpro-mm-4',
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
