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

const BASE = {
  contextFill: null,
  dismissal: undefined,
  canCompact: true,
  canStartHere: true,
  now: NOW,
};
const NO_COMPACTION = { ...makeSession().capabilities, contextCompaction: false };

test('resolveCompanionSessionHealthBannerModel hides healthy and worker-managed sessions', () => {
  assert.equal(
    resolveCompanionSessionHealthBannerModel({
      ...BASE,
      session: makeSession({ journalBytes: 10 * MIB }),
    }),
    null,
  );
  assert.equal(
    resolveCompanionSessionHealthBannerModel({
      ...BASE,
      session: makeSession({ workerManaged: true, journalBytes: 3072 * MIB }),
    }),
    null,
  );
});

test('age and spend alone show nothing on any runner while context and the log are healthy', () => {
  const contextFill = buildContextFillMetrics({
    usedTokens: 26_000,
    contextWindowTokens: 200_000,
    source: 'reported',
  });
  for (const runner of ['antigravity', 'codex', 'pi', 'claude'])
    for (const [hours, costUsd] of [
      [34, 0],
      [72, 0],
      [1, 50],
      [1, 200],
    ] as const)
      assert.equal(
        resolveCompanionSessionHealthBannerModel({
          ...BASE,
          contextFill,
          session: makeSession({
            runner,
            journalBytes: 61 * MIB,
            liveUsage: {
              sessionKey: 'usage',
              runner: runner,
              final: false,
              available: true,
              observedAt: new Date(NOW).toISOString(),
              costUsd,
            },
            startedAt: new Date(NOW - hours * 3_600_000).toISOString(),
            capabilities: runner === 'claude' ? makeSession().capabilities : NO_COMPACTION,
          }),
        }),
        null,
        `${runner} ${hours}h $${costUsd}`,
      );
});

test('a journal warning on a compacting session with healthy context starts as a quiet pill', () => {
  const quiet = resolveCompanionSessionHealthBannerModel({
    ...BASE,
    session: makeSession({ journalBytes: 600 * MIB }),
  });
  assert.ok(quiet);
  assert.equal(quiet.displayState, 'collapsed');
  assert.equal(quiet.explanation.urgency, 'optional');
  assert.doesNotMatch(quiet.accessibilityDescription, /re-sends/);
  assert.equal(quiet.snoozed, false);
  assert.equal(quiet.sheetSnoozeLabel, 'Snooze until critical');
  assert.equal(quiet.confirmLabel, 'Copy brief & start new session');

  const plain = resolveCompanionSessionHealthBannerModel({
    ...BASE,
    canStartHere: false,
    session: makeSession({ journalBytes: 600 * MIB, capabilities: NO_COMPACTION }),
  });
  assert.equal(plain?.displayState, 'collapsed');
  assert.equal(plain?.showCompact, false);
  assert.equal(plain?.confirmLabel, 'Copy brief');
});

test('a snooze survives later turns until critical, and a critical snooze keeps the red pill', () => {
  const session = makeSession({ journalBytes: 600 * MIB, capabilities: NO_COMPACTION });
  const warn = resolveCompanionSessionHealthBannerModel({
    ...BASE,
    session,
    contextFill: buildContextFillMetrics({
      usedTokens: 150_000,
      contextWindowTokens: 200_000,
      source: 'reported',
    }),
  });
  assert.ok(warn);
  assert.equal(warn.displayState, 'expanded');
  assert.equal(warn.snoozeLabel, 'Snooze');
  const dismissal = dismissNativeSessionHealthBanner(warn.tone, session.id);

  const laterTurn = resolveCompanionSessionHealthBannerModel({
    ...BASE,
    dismissal,
    session: { ...session, turnCount: 30, journalBytes: 1200 * MIB },
  });
  assert.equal(laterTurn?.displayState, 'collapsed');
  assert.equal(laterTurn?.snoozed, true);

  const contextFill = buildContextFillMetrics({
    usedTokens: 184_000,
    contextWindowTokens: 200_000,
    source: 'reported',
  });
  const escalated = resolveCompanionSessionHealthBannerModel({
    ...BASE,
    dismissal,
    contextFill,
    session,
  });
  assert.ok(escalated);
  assert.equal(escalated.displayState, 'expanded');
  assert.equal(escalated.tone, 'critical');
  assert.equal(escalated.pillLabel, '92% ctx');
  assert.equal(escalated.detailLabel, '600 MB · Session too large');
  assert.equal(escalated.snoozeLabel, 'Collapse');
  assert.equal(escalated.sheetSnoozeLabel, 'Collapse to pill');

  const criticalSnooze = dismissNativeSessionHealthBanner('critical', session.id);
  const collapsed = resolveCompanionSessionHealthBannerModel({
    ...BASE,
    dismissal: criticalSnooze,
    contextFill,
    session: { ...session, turnCount: 99 },
  });
  assert.equal(collapsed?.displayState, 'collapsed');
  assert.equal(collapsed?.tone, 'critical');
});
