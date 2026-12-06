import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildCompanionCopilotScreenContext,
  formatMessageWithScreenContext,
  isFullCopilotRoute,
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
  assert.equal(ctx.linkUrl, 'https://cc.example.test/#run/f1dcbcd4-99aa-44bb');
  assert.equal(
    ctx.contextHeader,
    '[Current screen: Run f1dcbcd4, slot=macpro-mm-4 | Link: https://cc.example.test/#run/f1dcbcd4-99aa-44bb]',
  );
  assert.ok(ctx.quickAsks.length >= 2 && ctx.quickAsks.length <= 3);
  assert.equal(ctx.quickAsks[0]?.label, 'Summarize status');
  assert.equal(ctx.quickAsks[1]?.label, "What's blocking this?");
});

test('buildCompanionCopilotScreenContext derives Slot, Decision Gate, PR, Fleet, Drops, Sessions, and Settings labels', () => {
  const slotCtx = buildCompanionCopilotScreenContext({
    pathname: '/slot/macpro-mm-4',
    params: { id: 'macpro-mm-4' },
  });
  assert.equal(slotCtx.chipLabel, 'Slot macpro-mm-4');

  const decisionCtx = buildCompanionCopilotScreenContext({
    pathname: '/decision/dec-1234567890',
    params: { id: 'dec-1234567890', decisionKind: 'review' },
  });
  assert.equal(decisionCtx.chipLabel, 'Decision Gate (dec-1234)');
  assert.equal(decisionCtx.quickAsks[0]?.label, 'Review risk & recommend');

  const prCtx = buildCompanionCopilotScreenContext({
    pathname: '/(tabs)/prs',
    params: { pr: '48322' },
  });
  assert.equal(prCtx.chipLabel, 'PR #48322');

  const fleetCtx = buildCompanionCopilotScreenContext({
    pathname: '/(tabs)/fleet',
    params: {},
    filters: { machines: ['macpro'], projects: [] },
  });
  assert.equal(fleetCtx.chipLabel, 'Fleet (macpro)');
  assert.equal(fleetCtx.quickAsks[0]?.label, 'What needs attention?');

  const dropsCtx = buildCompanionCopilotScreenContext({
    pathname: '/drops',
    params: {},
  });
  assert.equal(dropsCtx.chipLabel, 'Drops');
  assert.equal(dropsCtx.quickAsks[0]?.label, 'Explain this drop');

  const sessionsCtx = buildCompanionCopilotScreenContext({
    pathname: '/(tabs)/workers',
    params: {},
  });
  assert.equal(sessionsCtx.chipLabel, 'Sessions');

  const settingsCtx = buildCompanionCopilotScreenContext({
    pathname: '/(tabs)/settings',
    params: {},
  });
  assert.equal(settingsCtx.chipLabel, 'Settings');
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

  // Idempotent if already prefixed
  assert.equal(formatMessageWithScreenContext(attached, ctx, true), attached);

  // Detached returns clean user message
  assert.equal(
    formatMessageWithScreenContext('Why is this stuck?', ctx, false),
    'Why is this stuck?',
  );

  // Blank returns empty string
  assert.equal(formatMessageWithScreenContext('   ', ctx, true), '');
});
