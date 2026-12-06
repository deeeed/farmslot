import assert from 'node:assert/strict';
import test from 'node:test';

import {
  addCustomQuickAsk,
  defaultQuickAskConfig,
  toggleBuiltInQuickAskHidden,
} from '@farmslot/protocol';

import {
  buildCompanionCopilotScreenContext,
  formatMessageWithScreenContext,
  isFullCopilotRoute,
  quickAskContextForCompanionPath,
} from './copilot-screen-context';

test('isFullCopilotRoute identifies standalone Co-Pilot routes and ignores other screens', () => {
  assert.equal(isFullCopilotRoute('/copilot'), true);
  assert.equal(isFullCopilotRoute('/(tabs)/copilot'), true);
  assert.equal(isFullCopilotRoute('/(tabs)/copilot/'), true);
  assert.equal(isFullCopilotRoute('/(tabs)/fleet'), false);
  assert.equal(isFullCopilotRoute('/run/abc12345'), false);
  assert.equal(isFullCopilotRoute('/native'), false);
});

test('buildCompanionCopilotScreenContext derives Run label, structured header with link, and quick asks', () => {
  const ctx = buildCompanionCopilotScreenContext({
    pathname: '/run/f1dcbcd4-99aa-44bb',
    params: { id: 'f1dcbcd4-99aa-44bb', slotId: 'macpro-mm-4' },
    sharedViewUrl: 'https://cc.example.test/#run/f1dcbcd4-99aa-44bb',
  });

  assert.equal(ctx.chipLabel, 'Run f1dcbcd4');
  assert.equal(ctx.quickAskContext, 'run');
  assert.equal(ctx.linkUrl, 'https://cc.example.test/#run/f1dcbcd4-99aa-44bb');
  assert.equal(
    ctx.contextHeader,
    '[Current screen: Run f1dcbcd4, slot=macpro-mm-4 | Link: https://cc.example.test/#run/f1dcbcd4-99aa-44bb]',
  );
  assert.ok(ctx.quickAsks.length >= 2);
  assert.equal(ctx.quickAsks[0]?.label, 'Summarize status');
  assert.equal(ctx.quickAsks[1]?.label, 'Why is this stalled?');
});

test('buildCompanionCopilotScreenContext derives Slot, Decision Gate, PR, Fleet, Drops, Sessions, and Settings labels', () => {
  const slotCtx = buildCompanionCopilotScreenContext({
    pathname: '/slot/macpro-mm-4',
    params: { id: 'macpro-mm-4' },
  });
  assert.equal(slotCtx.chipLabel, 'Slot macpro-mm-4');
  assert.equal(slotCtx.quickAskContext, 'slot');

  const decisionCtx = buildCompanionCopilotScreenContext({
    pathname: '/decision/dec-1234567890',
    params: { id: 'dec-1234567890', decisionKind: 'review' },
  });
  assert.equal(decisionCtx.chipLabel, 'Decision Gate (dec-1234)');
  assert.equal(decisionCtx.quickAskContext, 'decision');
  assert.equal(decisionCtx.quickAsks[0]?.label, 'Review risk & recommend');

  const prCtx = buildCompanionCopilotScreenContext({
    pathname: '/(tabs)/prs',
    params: { pr: '48322' },
  });
  assert.equal(prCtx.chipLabel, 'PR #48322');
  assert.equal(prCtx.quickAskContext, 'pr');

  const fleetCtx = buildCompanionCopilotScreenContext({
    pathname: '/(tabs)/fleet',
    params: {},
    filters: { machines: ['macpro'], projects: [] },
  });
  assert.equal(fleetCtx.chipLabel, 'Fleet (macpro)');
  assert.equal(fleetCtx.quickAskContext, 'fleet');
  assert.equal(fleetCtx.quickAsks[0]?.label, "What's blocked?");

  const dropsCtx = buildCompanionCopilotScreenContext({
    pathname: '/drops',
    params: {},
  });
  assert.equal(dropsCtx.chipLabel, 'Drops');
  assert.equal(dropsCtx.quickAskContext, 'drops');
  assert.equal(dropsCtx.quickAsks[0]?.label, 'Explain this drop');

  const sessionsCtx = buildCompanionCopilotScreenContext({
    pathname: '/(tabs)/workers',
    params: {},
  });
  assert.equal(sessionsCtx.chipLabel, 'Sessions');
  assert.equal(sessionsCtx.quickAskContext, 'session');

  const settingsCtx = buildCompanionCopilotScreenContext({
    pathname: '/(tabs)/settings',
    params: {},
  });
  assert.equal(settingsCtx.chipLabel, 'Settings');
  assert.equal(settingsCtx.quickAskContext, 'copilot');
});

test('buildCompanionCopilotScreenContext respects custom and hidden Quick Asks', () => {
  let config = defaultQuickAskConfig();
  config = toggleBuiltInQuickAskHidden(config, 'drops-explain', true);
  config = addCustomQuickAsk(config, {
    label: 'Action list',
    prompt: 'List concrete action items.',
    contexts: ['drops'],
  });
  const ctx = buildCompanionCopilotScreenContext({
    pathname: '/drops',
    params: {},
    quickAskConfig: config,
  });
  assert.equal(
    ctx.quickAsks.some((chip) => chip.id === 'drops-explain'),
    false,
  );
  assert.equal(
    ctx.quickAsks.some((chip) => chip.label === 'Action list'),
    true,
  );
  assert.equal(quickAskContextForCompanionPath('/terminal/worker'), 'terminal');
  assert.equal(quickAskContextForCompanionPath('/workspace/slot/mac-1/terminal'), 'terminal');
});

test('formatMessageWithScreenContext attaches context header once and respects detach toggle', () => {
  const ctx = buildCompanionCopilotScreenContext({
    pathname: '/slot/macpro-mm-4',
    params: { id: 'macpro-mm-4' },
    sharedViewUrl: 'https://cc.example.test/#slot/macpro-mm-4',
  });

  const attached = formatMessageWithScreenContext('Why is this stuck?', ctx, true);
  assert.equal(
    attached,
    '[Current screen: Slot macpro-mm-4 | Link: https://cc.example.test/#slot/macpro-mm-4]\n\nWhy is this stuck?',
  );

  assert.equal(formatMessageWithScreenContext(attached, ctx, true), attached);
  assert.equal(
    formatMessageWithScreenContext('Why is this stuck?', ctx, false),
    'Why is this stuck?',
  );
  assert.equal(formatMessageWithScreenContext('   ', ctx, true), '');
});
