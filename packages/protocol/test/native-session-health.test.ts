import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveNativeSessionContextFill } from '../src/client-cache/native-context-meter.js';
import {
  buildNativeSessionHandoverBrief,
  DEFAULT_NATIVE_SESSION_HEALTH_POLICY,
  dismissNativeSessionHealthBanner,
  evaluateNativeSessionHealth,
  formatNativeSessionHealthPillLabel,
  formatNativeSessionHealthStripDetail,
  NATIVE_SESSION_HANDOVER_MAX_BYTES,
  nativeSessionHealthAction,
  nativeSessionHealthTurnKey,
  resolveNativeSessionHealthBannerState,
  resolveNativeSessionHealthPolicy,
} from '../src/native-session-models/session-health.js';
import type { NativeSessionCapabilities, NativeSessionEvent } from '../src/rpc/native-session.js';

const MIB = 1024 * 1024;
const NOW = Date.parse('2026-12-18T12:00:00.000Z');
const capabilities = (contextCompaction: boolean): { capabilities: NativeSessionCapabilities } => ({
  capabilities: {
    modes: ['default'],
    streaming: true,
    tools: true,
    approvals: true,
    questions: true,
    interrupt: true,
    resume: true,
    contextCompaction,
  },
});

test('threshold evaluation is ok below every warn line and absent readings never breach', () => {
  assert.deepEqual(evaluateNativeSessionHealth({ now: NOW }), { tone: 'ok', signals: [] });
  const below = evaluateNativeSessionHealth({
    fillPercent: 69,
    journalBytes: 50 * MIB - 1,
    costUsd: 49.99,
    startedAt: new Date(NOW - 23 * 3_600_000).toISOString(),
    now: NOW,
  });
  assert.equal(below.tone, 'ok');
});

test('each signal reaches warn at its warn line and critical at its critical line', () => {
  const warn = evaluateNativeSessionHealth({
    fillPercent: 70,
    journalBytes: 50 * MIB,
    costUsd: 50,
    startedAt: new Date(NOW - 24 * 3_600_000).toISOString(),
    now: NOW,
  });
  assert.equal(warn.tone, 'warn');
  assert.deepEqual(
    warn.signals.map((s) => [s.kind, s.tone]),
    [
      ['context', 'warn'],
      ['journal', 'warn'],
      ['cost', 'warn'],
      ['age', 'warn'],
    ],
  );
  const critical = evaluateNativeSessionHealth({
    fillPercent: 40,
    journalBytes: 150 * MIB,
    costUsd: 60,
    now: NOW,
  });
  assert.equal(critical.tone, 'critical');
  assert.deepEqual(critical.signals[0], {
    kind: 'journal',
    tone: 'critical',
    value: 150 * MIB,
    threshold: 150 * MIB,
    label: 'journal 150 MB',
  });
  assert.equal(critical.signals[1]?.kind, 'cost');
  assert.equal(evaluateNativeSessionHealth({ fillPercent: 85, now: NOW }).tone, 'critical');
});

test('policy overrides apply and inverted or invalid thresholds are rejected', () => {
  const policy = resolveNativeSessionHealthPolicy({
    journalWarnBytes: MIB,
    journalCriticalBytes: 2 * MIB,
  });
  assert.equal(policy.contextWarnPercent, DEFAULT_NATIVE_SESSION_HEALTH_POLICY.contextWarnPercent);
  assert.equal(
    evaluateNativeSessionHealth({ journalBytes: 2 * MIB, now: NOW }, policy).tone,
    'critical',
  );
  assert.throws(
    () => resolveNativeSessionHealthPolicy({ costWarnUsd: 300 }),
    /costWarnUsd must be below/,
  );
  assert.throws(() => resolveNativeSessionHealthPolicy({ ageWarnHours: 0 }), /positive number/);
  assert.throws(
    () => resolveNativeSessionHealthPolicy({ contextCriticalPercent: 120 }),
    /at most 100/,
  );
});

test('handover readiness: context-only breach compacts natively, any growth breach hands over', () => {
  const context = evaluateNativeSessionHealth({
    fillPercent: 90,
    journalBytes: 60 * MIB,
    now: NOW,
  });
  assert.equal(nativeSessionHealthAction(context, capabilities(true)), 'compact');
  assert.equal(nativeSessionHealthAction(context, capabilities(false)), 'handover');
  const journal = evaluateNativeSessionHealth({
    fillPercent: 90,
    journalBytes: 200 * MIB,
    now: NOW,
  });
  assert.equal(nativeSessionHealthAction(journal, capabilities(true)), 'handover');
  const ok = evaluateNativeSessionHealth({ fillPercent: 10, now: NOW });
  assert.equal(nativeSessionHealthAction(ok, capabilities(true)), 'none');
});

test('banner dismissal collapses warn and critical into a pill for the turn, lapses next turn, and re-expands on escalation', () => {
  const session = { id: 's1', turnCount: 4 };
  const key = nativeSessionHealthTurnKey(session);
  const nextTurn = nativeSessionHealthTurnKey({ ...session, turnCount: 5 });
  const otherSession = nativeSessionHealthTurnKey({ id: 's2', turnCount: 4 });

  assert.equal(resolveNativeSessionHealthBannerState('ok', undefined, key), 'hidden');
  assert.equal(dismissNativeSessionHealthBanner('ok', key), undefined);

  // Warn: starts expanded, collapses when dismissed, re-expands when cleared or on next turn.
  assert.equal(resolveNativeSessionHealthBannerState('warn', undefined, key), 'expanded');
  const warnDismissed = dismissNativeSessionHealthBanner('warn', key);
  assert.deepEqual(warnDismissed, { turnKey: key, tone: 'warn' });
  assert.equal(resolveNativeSessionHealthBannerState('warn', warnDismissed, key), 'collapsed');
  assert.equal(resolveNativeSessionHealthBannerState('warn', undefined, key), 'expanded');
  assert.equal(resolveNativeSessionHealthBannerState('warn', warnDismissed, nextTurn), 'expanded');
  assert.equal(
    resolveNativeSessionHealthBannerState('warn', warnDismissed, otherSession),
    'expanded',
  );

  // Same-turn escalation from warn -> critical re-expands the strip.
  assert.equal(resolveNativeSessionHealthBannerState('critical', warnDismissed, key), 'expanded');

  // Critical: collapses into a pill on dismiss (never hidden), re-expands on tap or next turn.
  const criticalDismissed = dismissNativeSessionHealthBanner('critical', key);
  assert.deepEqual(criticalDismissed, { turnKey: key, tone: 'critical' });
  assert.equal(
    resolveNativeSessionHealthBannerState('critical', criticalDismissed, key),
    'collapsed',
  );
  assert.equal(resolveNativeSessionHealthBannerState('critical', undefined, key), 'expanded');
  assert.equal(
    resolveNativeSessionHealthBannerState('critical', criticalDismissed, nextTurn),
    'expanded',
  );
  assert.notEqual(
    resolveNativeSessionHealthBannerState('critical', criticalDismissed, key),
    'hidden',
  );
});

test('compact pill label and strip detail derive from the highest-severity signal', () => {
  const ok = evaluateNativeSessionHealth({ fillPercent: 20, now: NOW });
  assert.equal(formatNativeSessionHealthPillLabel(ok), '');
  assert.equal(formatNativeSessionHealthStripDetail(ok), '');

  const journalCritical = evaluateNativeSessionHealth({ journalBytes: 760 * MIB, now: NOW });
  assert.equal(formatNativeSessionHealthPillLabel(journalCritical), '760 MB');
  assert.equal(formatNativeSessionHealthStripDetail(journalCritical), 'Session too large');

  // Critical journal wins over warn context as highest-severity pill label.
  const journalCriticalContextWarn = evaluateNativeSessionHealth({
    fillPercent: 74,
    journalBytes: 760 * MIB,
    now: NOW,
  });
  assert.equal(formatNativeSessionHealthPillLabel(journalCriticalContextWarn), '760 MB');
  assert.equal(
    formatNativeSessionHealthStripDetail(journalCriticalContextWarn),
    '74% ctx · Session too large',
  );

  const contextCritical = evaluateNativeSessionHealth({ fillPercent: 92.4, now: NOW });
  assert.equal(formatNativeSessionHealthPillLabel(contextCritical), '92% ctx');
  assert.equal(formatNativeSessionHealthStripDetail(contextCritical), 'Session too large');

  const costPolicy = resolveNativeSessionHealthPolicy({ costWarnUsd: 10, costCriticalUsd: 50 });
  const costWarn = evaluateNativeSessionHealth({ costUsd: 12.4, now: NOW }, costPolicy);
  assert.equal(formatNativeSessionHealthPillLabel(costWarn), '$12.40');
  assert.equal(formatNativeSessionHealthStripDetail(costWarn), 'Session growing');

  const ageWarn = evaluateNativeSessionHealth({
    startedAt: new Date(NOW - 30 * 3_600_000).toISOString(),
    now: NOW,
  });
  assert.equal(formatNativeSessionHealthPillLabel(ageWarn), '30h');
  assert.equal(formatNativeSessionHealthStripDetail(ageWarn), 'Session growing');
});

test('handover brief is structured, names the session and stays bounded', () => {
  const evaluation = evaluateNativeSessionHealth({ journalBytes: 400 * MIB, now: NOW });
  const brief = buildNativeSessionHandoverBrief(
    {
      id: 'e263ed71',
      name: 'Lead',
      cwd: '/tmp/repo',
      runner: 'claude',
      model: 'opus',
      executionNodeId: 'local',
      turnCount: 812,
      openingPromptSnippet: 'x'.repeat(10_000),
    },
    evaluation,
  );
  assert.match(brief, /^# Session handover/);
  assert.match(brief, /`e263ed71` \("Lead"\)/);
  assert.match(brief, /- journal 400 MB \(critical\)/);
  assert.match(brief, /farmslot chat read e263ed71/);
  assert.ok(Buffer.byteLength(brief) <= NATIVE_SESSION_HANDOVER_MAX_BYTES);
});

test('context fill metrics carry journal size, turn count and cost from the session', () => {
  const event: NativeSessionEvent = {
    sessionId: 's1',
    generation: 'g1',
    sequence: 1,
    type: 'turn.usage',
    at: '2026-12-18T11:00:00.000Z',
    usage: { context: { used: 150_000, size: 200_000 } },
  };
  const session = {
    runner: 'claude',
    journalBytes: 60 * MIB,
    turnCount: 12,
    liveUsage: undefined,
  };
  const metrics = resolveNativeSessionContextFill(session, [event]);
  assert.equal(metrics?.fillPercent, 75);
  assert.equal(metrics?.tone, 'warn');
  assert.equal(metrics?.journalBytes, 60 * MIB);
  assert.equal(metrics?.turnCount, 12);
  // An unchanged retained reading keeps its identity, so cached renders do not churn.
  assert.equal(resolveNativeSessionContextFill(session, [], metrics), metrics);
});
