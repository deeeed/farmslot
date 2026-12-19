import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeSessionInfo } from '@farmslot/protocol';
import { buildContextFillMetrics } from '@farmslot/protocol/client-cache';
import { dismissNativeSessionHealthBanner } from '@farmslot/protocol/native-session-models';

import { resolveCompanionSessionHealthBannerModel } from './native-session-health-banner-model';

const MIB = 1024 * 1024;
const NOW = Date.parse('2026-12-19T00:00:00.000Z');

function makeSession(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: 'sess-health-1',
    generation: 'gen-1',
    hostPid: 100,
    runner: 'claude',
    nativeSessionId: 'ns-1',
    ownerPrincipalId: 'owner-1',
    executionNodeId: 'local',
    accountContextId: 'native-local:owner-1',
    cwd: '/tmp/workspace',
    executable: 'claude',
    version: '1.0.0',
    model: 'claude-opus-4',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    turnCount: 8,
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
      contextCompaction: true,
    },
    ...overrides,
  };
}

test('resolveCompanionSessionHealthBannerModel hides healthy and worker-managed sessions', () => {
  const healthy = resolveCompanionSessionHealthBannerModel({
    session: makeSession({ journalBytes: 10 * MIB }),
    contextFill: null,
    dismissal: undefined,
    canCompact: true,
    canStartHere: true,
    copyFailed: false,
    now: NOW,
  });
  assert.equal(healthy, null);

  const worker = resolveCompanionSessionHealthBannerModel({
    session: makeSession({ workerManaged: true, journalBytes: 760 * MIB }),
    contextFill: null,
    dismissal: undefined,
    canCompact: true,
    canStartHere: true,
    copyFailed: false,
    now: NOW,
  });
  assert.equal(worker, null);
});

test('dismissing critical or warn collapses into a tappable pill and tapping re-expands', () => {
  const session = makeSession({ journalBytes: 760 * MIB });
  const expanded = resolveCompanionSessionHealthBannerModel({
    session,
    contextFill: null,
    dismissal: undefined,
    canCompact: true,
    canStartHere: true,
    copyFailed: false,
    now: NOW,
  });
  assert.ok(expanded);
  assert.equal(expanded.displayState, 'expanded');
  assert.equal(expanded.tone, 'critical');
  assert.equal(expanded.pillLabel, '760 MB');
  assert.equal(expanded.detailLabel, 'Session too large');
  assert.equal(expanded.showCompact, true);
  assert.equal(expanded.handoverLabel, 'Hand over');

  const dismissal = dismissNativeSessionHealthBanner(expanded.tone, expanded.turnKey);
  const collapsed = resolveCompanionSessionHealthBannerModel({
    session,
    contextFill: null,
    dismissal,
    canCompact: true,
    canStartHere: true,
    copyFailed: false,
    now: NOW,
  });
  assert.ok(collapsed);
  assert.equal(collapsed.displayState, 'collapsed');
  assert.equal(collapsed.tone, 'critical');
  assert.equal(collapsed.pillLabel, '760 MB');

  // Re-expanding clears dismissal; advancing turn also lapses dismissal.
  const reExpanded = resolveCompanionSessionHealthBannerModel({
    session,
    contextFill: null,
    dismissal: undefined,
    canCompact: true,
    canStartHere: true,
    copyFailed: false,
    now: NOW,
  });
  assert.equal(reExpanded?.displayState, 'expanded');

  const nextTurn = resolveCompanionSessionHealthBannerModel({
    session: makeSession({ journalBytes: 760 * MIB, turnCount: 9 }),
    contextFill: null,
    dismissal,
    canCompact: true,
    canStartHere: true,
    copyFailed: false,
    now: NOW,
  });
  assert.equal(nextTurn?.displayState, 'expanded');
});

test('same-turn escalation from warn to critical re-expands and action labels reflect capabilities', () => {
  const warnSession = makeSession({
    journalBytes: 60 * MIB,
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
      contextCompaction: false,
    },
  });
  const warnExpanded = resolveCompanionSessionHealthBannerModel({
    session: warnSession,
    contextFill: null,
    dismissal: undefined,
    canCompact: true,
    canStartHere: false,
    copyFailed: false,
    now: NOW,
  });
  assert.ok(warnExpanded);
  assert.equal(warnExpanded.tone, 'warn');
  assert.equal(warnExpanded.pillLabel, '60 MB');
  assert.equal(warnExpanded.showCompact, false);
  assert.equal(warnExpanded.handoverLabel, 'Copy brief');

  const warnDismissed = dismissNativeSessionHealthBanner(warnExpanded.tone, warnExpanded.turnKey);
  const warnCollapsed = resolveCompanionSessionHealthBannerModel({
    session: warnSession,
    contextFill: null,
    dismissal: warnDismissed,
    canCompact: true,
    canStartHere: false,
    copyFailed: true,
    now: NOW,
  });
  assert.equal(warnCollapsed?.displayState, 'collapsed');
  assert.equal(warnCollapsed?.handoverLabel, 'Retry');

  // Context jumping to 92% on the same turn escalates to critical and re-expands the strip.
  const contextFill = buildContextFillMetrics({
    usedTokens: 184_000,
    contextWindowTokens: 200_000,
    source: 'reported',
  });
  const escalated = resolveCompanionSessionHealthBannerModel({
    session: warnSession,
    contextFill,
    dismissal: warnDismissed,
    canCompact: true,
    canStartHere: true,
    copyFailed: false,
    now: NOW,
  });
  assert.ok(escalated);
  assert.equal(escalated.displayState, 'expanded');
  assert.equal(escalated.tone, 'critical');
  assert.equal(escalated.pillLabel, '92% ctx');
  assert.equal(escalated.detailLabel, '60 MB · Session too large');
});
