import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveNativeSessionContextFill } from '../src/client-cache/native-context-meter.js';
import {
  actionableNativeSessionHealth,
  buildNativeSessionHandoverBrief,
  DEFAULT_NATIVE_SESSION_HEALTH_POLICY,
  describeNativeSessionHealth,
  dismissNativeSessionHealthBanner,
  evaluateNativeSessionHealth,
  formatNativeSessionHealthPillLabel,
  formatNativeSessionHealthStripDetail,
  isNativeSessionHealthSnoozed,
  isQuietNativeSessionHealthWarning,
  NATIVE_SESSION_HANDOVER_MAX_BYTES,
  nativeSessionHealthAction,
  recentHandoverMessages,
  resolveNativeSessionHealthBannerState,
  resolveNativeSessionHealthPolicy,
} from '../src/native-session-models/session-health.js';
import { explainNativeSessionHealth } from '../src/native-session-models/session-health-explain.js';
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
    journalBytes: 512 * MIB,
    costUsd: 49.99,
    startedAt: new Date(NOW - 23 * 3_600_000).toISOString(),
    now: NOW,
  });
  assert.equal(below.tone, 'ok');
});

test('each signal reaches warn at its warn line, a journal just above it, and critical at its critical line', () => {
  const warn = evaluateNativeSessionHealth({
    fillPercent: 70,
    journalBytes: 512 * MIB + 1,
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
    journalBytes: 2048 * MIB,
    costUsd: 60,
    now: NOW,
  });
  assert.equal(critical.tone, 'critical');
  assert.deepEqual(critical.signals[0], {
    kind: 'journal',
    tone: 'critical',
    value: 2048 * MIB,
    threshold: 2048 * MIB,
    label: 'journal 2.0 GB',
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

test('handover readiness: a critical context compacts natively beside any growth, growth alone hands over', () => {
  const context = evaluateNativeSessionHealth({
    fillPercent: 90,
    journalBytes: 600 * MIB,
    now: NOW,
  });
  assert.equal(nativeSessionHealthAction(context, capabilities(true)), 'compact');
  assert.equal(nativeSessionHealthAction(context, capabilities(false)), 'handover');
  const journal = evaluateNativeSessionHealth({
    fillPercent: 90,
    journalBytes: 3072 * MIB,
    now: NOW,
  });
  assert.equal(nativeSessionHealthAction(journal, capabilities(true)), 'compact');
  assert.equal(nativeSessionHealthAction(journal, capabilities(false)), 'handover');
  const logOnly = evaluateNativeSessionHealth({
    fillPercent: 40,
    journalBytes: 3072 * MIB,
    now: NOW,
  });
  assert.equal(nativeSessionHealthAction(logOnly, capabilities(true)), 'handover');
  const ok = evaluateNativeSessionHealth({ fillPercent: 10, now: NOW });
  assert.equal(nativeSessionHealthAction(ok, capabilities(true)), 'none');
});

test('age and spend alone never show a banner, at any tone, on any runner, snoozed or not', () => {
  for (const compacts of [true, false])
    for (const [hours, costUsd] of [
      [34, undefined],
      [72, undefined],
      [1, 50],
      [1, 200],
      [100, 250],
    ] as const) {
      const evaluation = evaluateNativeSessionHealth({
        fillPercent: 13,
        journalBytes: 61 * MIB,
        costUsd,
        startedAt: new Date(NOW - hours * 3_600_000).toISOString(),
        now: NOW,
      });
      const label = `${hours}h $${costUsd ?? 0} compacts=${compacts}`;
      const session = { id: 's1', ...capabilities(compacts) };
      assert.notEqual(evaluation.tone, 'ok', label);
      assert.equal(isQuietNativeSessionHealthWarning(evaluation), true, label);
      for (const dismissal of [undefined, { sessionId: 's1', tone: 'critical' as const }])
        assert.equal(
          resolveNativeSessionHealthBannerState(evaluation, session, dismissal),
          'hidden',
          label,
        );
      const copy = explainNativeSessionHealth(evaluation, session, { fillPercent: 13 });
      assert.equal(copy.urgency, 'optional', label);
      assert.match(copy.headline, /Prompt context is still healthy/, label);
    }
});

test('critical age and spend beside a growing log or context never set the tone, the label or the urgency', () => {
  const session = { id: 's1', ...capabilities(false) };
  const old = { costUsd: 250, startedAt: new Date(NOW - 100 * 3_600_000).toISOString(), now: NOW };
  const log = evaluateNativeSessionHealth({ ...old, fillPercent: 13, journalBytes: 600 * MIB });
  assert.equal(log.tone, 'critical');
  const quiet = actionableNativeSessionHealth(log);
  assert.equal(quiet.tone, 'warn');
  assert.equal(formatNativeSessionHealthPillLabel(quiet), '600 MB');
  assert.deepEqual(
    quiet.signals.map((entry) => [entry.kind, entry.tone]),
    [
      ['journal', 'warn'],
      ['cost', 'critical'],
      ['age', 'critical'],
    ],
  );
  assert.equal(resolveNativeSessionHealthBannerState(log, session, undefined), 'collapsed');
  assert.equal(explainNativeSessionHealth(log, session).urgency, 'optional');

  const filling = evaluateNativeSessionHealth({ ...old, fillPercent: 75 });
  assert.equal(actionableNativeSessionHealth(filling).tone, 'warn');
  assert.equal(resolveNativeSessionHealthBannerState(filling, session, undefined), 'expanded');
  assert.equal(explainNativeSessionHealth(filling, session).urgency, 'recommended');
  const full = evaluateNativeSessionHealth({ ...old, fillPercent: 88 });
  assert.equal(explainNativeSessionHealth(full, session).urgency, 'urgent');
});

test('a warn journal with healthy context is a quiet pill on any runner; context warn and critical expand', () => {
  const compacting = { id: 's1', ...capabilities(true) };
  const plain = { id: 's1', ...capabilities(false) };
  const ok = evaluateNativeSessionHealth({ fillPercent: 10, now: NOW });
  assert.equal(resolveNativeSessionHealthBannerState(ok, compacting, undefined), 'hidden');

  const journalWarn = evaluateNativeSessionHealth({
    fillPercent: 30,
    journalBytes: 600 * MIB,
    now: NOW,
  });
  assert.equal(
    resolveNativeSessionHealthBannerState(journalWarn, compacting, undefined),
    'collapsed',
  );
  assert.equal(resolveNativeSessionHealthBannerState(journalWarn, plain, undefined), 'collapsed');

  const contextWarn = evaluateNativeSessionHealth({
    fillPercent: 74,
    journalBytes: 600 * MIB,
    now: NOW,
  });
  assert.equal(
    resolveNativeSessionHealthBannerState(contextWarn, compacting, undefined),
    'expanded',
  );
  const journalCritical = evaluateNativeSessionHealth({ journalBytes: 3072 * MIB, now: NOW });
  assert.equal(
    resolveNativeSessionHealthBannerState(journalCritical, compacting, undefined),
    'expanded',
  );
});

test('a snooze lasts the whole session until it turns critical, and a critical snooze keeps the pill', () => {
  const session = { id: 's1', ...capabilities(false) };
  const otherSession = { id: 's2', ...capabilities(false) };
  const warn = evaluateNativeSessionHealth({ fillPercent: 75, now: NOW });
  const laterWarn = evaluateNativeSessionHealth({
    fillPercent: 80,
    journalBytes: 900 * MIB,
    now: NOW,
  });
  const critical = evaluateNativeSessionHealth({ journalBytes: 3072 * MIB, now: NOW });

  assert.equal(dismissNativeSessionHealthBanner('ok', 's1'), undefined);
  assert.equal(resolveNativeSessionHealthBannerState(warn, session, undefined), 'expanded');
  const warnSnooze = dismissNativeSessionHealthBanner('warn', 's1');
  assert.deepEqual(warnSnooze, { sessionId: 's1', tone: 'warn' });
  assert.equal(resolveNativeSessionHealthBannerState(warn, session, warnSnooze), 'collapsed');
  // Later turns, with more growth and a context warning, stay snoozed: no turn key resets it.
  assert.equal(resolveNativeSessionHealthBannerState(laterWarn, session, warnSnooze), 'collapsed');
  assert.equal(isNativeSessionHealthSnoozed('warn', 's1', warnSnooze), true);
  // Another session is not snoozed.
  assert.equal(resolveNativeSessionHealthBannerState(warn, otherSession, warnSnooze), 'expanded');
  // Escalation to critical breaks a warn snooze.
  assert.equal(resolveNativeSessionHealthBannerState(critical, session, warnSnooze), 'expanded');
  assert.equal(isNativeSessionHealthSnoozed('critical', 's1', warnSnooze), false);

  const criticalSnooze = dismissNativeSessionHealthBanner('critical', 's1');
  assert.deepEqual(criticalSnooze, { sessionId: 's1', tone: 'critical' });
  assert.equal(
    resolveNativeSessionHealthBannerState(critical, session, criticalSnooze),
    'collapsed',
  );
  assert.equal(resolveNativeSessionHealthBannerState(warn, session, criticalSnooze), 'collapsed');
  assert.equal(
    resolveNativeSessionHealthBannerState(critical, otherSession, criticalSnooze),
    'expanded',
  );
});

test('explanations are compaction-aware and describe handover as non-destructive', () => {
  const lean = {
    ...capabilities(true),
    journalBytes: 600 * MIB,
    startedAt: new Date(NOW - 30 * 3_600_000).toISOString(),
  };
  const journalAgeWarn = evaluateNativeSessionHealth({
    fillPercent: 20,
    journalBytes: lean.journalBytes,
    startedAt: lean.startedAt,
    now: NOW,
  });
  const quiet = explainNativeSessionHealth(
    journalAgeWarn,
    lean,
    { fillPercent: 20 },
    { now: NOW, handover: 'copy-and-launch' },
  );
  assert.equal(quiet.urgency, 'optional');
  assert.match(quiet.headline, /Prompt context is still healthy/);
  assert.deepEqual(
    quiet.metrics.map((row) => [row.label, row.value, row.tone]),
    [
      ['Context', '20%', 'ok'],
      ['Session log', '600 MB', 'warn'],
      ['Age', '30h', 'warn'],
    ],
  );
  assert.equal(quiet.whyTriggered.length, 2);
  assert.match(quiet.whyTriggered[0] ?? '', /session log is 600 MB \(warning at 512 MB\)/);
  assert.match(
    quiet.whyTriggered[0] ?? '',
    /Compaction keeps prompt context lean\. The session log uses disk space and adds to host startup time; it does not fill host memory\. A fresh session starts a new log/,
  );
  assert.match(quiet.whyTriggered[1] ?? '', /run for 30h/);
  for (const text of [
    ...quiet.whyTriggered,
    quiet.headline,
    describeNativeSessionHealth(journalAgeWarn, lean),
  ])
    assert.doesNotMatch(text, /re-sends/);
  const critical = evaluateNativeSessionHealth({ journalBytes: 3072 * MIB, now: NOW });
  assert.doesNotMatch(describeNativeSessionHealth(critical, lean), /re-sends/);
  assert.doesNotMatch(describeNativeSessionHealth(critical, lean), /out-of-memory|crash/);
  assert.match(describeNativeSessionHealth(critical, lean), /does not fill host memory/);

  const handover = quiet.whatHandoverDoes.join(' ');
  assert.match(handover, /Builds a short handover brief/);
  assert.match(handover, /original task when it is known/);
  assert.match(
    handover,
    /Copies the brief to the clipboard and opens a fresh session launcher in the same workspace/,
  );
  assert.match(handover, /This session stays open and keeps running/);
  assert.match(
    handover,
    /Child lanes, the session name or alias, and active watches stay with this session/,
  );

  // Without compaction, or with context breaching, re-sending history is the honest reason.
  const plain = { ...capabilities(false), journalBytes: 600 * MIB };
  const plainWarn = evaluateNativeSessionHealth({ journalBytes: 600 * MIB, now: NOW });
  const plainCopy = explainNativeSessionHealth(plainWarn, plain, null, { now: NOW });
  assert.equal(plainCopy.urgency, 'optional');
  // Neither measured nor compacted: the copy claims nothing about context.
  assert.equal(plainCopy.headline, 'The session log is growing.');
  assert.doesNotMatch(describeNativeSessionHealth(plainWarn, plain), /re-sends/);
  assert.match(
    describeNativeSessionHealth(plainWarn, plain),
    /uses disk space and adds to host startup time/,
  );
  const plainContextWarn = evaluateNativeSessionHealth({ fillPercent: 75, now: NOW });
  assert.match(describeNativeSessionHealth(plainContextWarn, plain), /re-sends more history/);
  const contextWarn = evaluateNativeSessionHealth({ fillPercent: 75, now: NOW });
  const contextCopy = explainNativeSessionHealth(
    contextWarn,
    lean,
    { fillPercent: 75 },
    { now: NOW },
  );
  assert.equal(contextCopy.urgency, 'recommended');
  assert.match(
    contextCopy.whyTriggered[0] ?? '',
    /Prompt context is 75% full .* compacting summarizes it/,
  );

  // Each delivery describes exactly what its button does.
  const deliveries = (['draft', 'copy-and-launch', 'copy'] as const).map(
    (handover) =>
      explainNativeSessionHealth(plainWarn, plain, null, { now: NOW, handover })
        .whatHandoverDoes[1],
  );
  assert.match(deliveries[0] ?? '', /with the brief as its first message/);
  assert.doesNotMatch(deliveries[0] ?? '', /clipboard/);
  assert.match(deliveries[1] ?? '', /clipboard and opens a fresh session launcher/);
  assert.match(deliveries[2] ?? '', /^Copies the brief to the clipboard\. Start a fresh session/);
  assert.doesNotMatch(deliveries[2] ?? '', /opens/);
  assert.deepEqual(explainNativeSessionHealth(plainWarn, plain).whatHandoverDoes[1], deliveries[2]);

  // An unmeasured context never claims to be healthy.
  assert.match(
    explainNativeSessionHealth(journalAgeWarn, lean, null, { now: NOW }).headline,
    /This runner compacts its prompt context/,
  );

  // Spend alone, with a small context and log, claims neither a large session nor a long history.
  const costCritical = evaluateNativeSessionHealth({
    costUsd: 250,
    fillPercent: 1,
    journalBytes: 1024,
    now: NOW,
  });
  for (const subject of [lean, plain]) {
    const text = describeNativeSessionHealth(costCritical, subject);
    assert.doesNotMatch(text, /out-of-memory|re-sends|long history/);
    const copy = explainNativeSessionHealth(
      costCritical,
      subject,
      { fillPercent: 1 },
      { now: NOW },
    );
    assert.equal(copy.headline, 'Long-running session. Prompt context is still healthy.');
    assert.doesNotMatch(
      [copy.headline, ...copy.whyTriggered].join(' '),
      /too large|long history|re-sends/,
    );
  }
  const ageWarn = evaluateNativeSessionHealth({
    startedAt: new Date(NOW - 30 * 3_600_000).toISOString(),
    now: NOW,
  });
  const ageCopy = explainNativeSessionHealth(ageWarn, plain, null, { now: NOW });
  assert.equal(ageCopy.headline, 'This session has been running a long time.');
  assert.doesNotMatch(ageCopy.whyTriggered.join(' '), /long history|re-sends/);

  const urgent = explainNativeSessionHealth(
    critical,
    { ...lean, journalBytes: 3072 * MIB, liveUsage: { costUsd: 12.4 } },
    null,
    { now: NOW },
  );
  // A large log alone is information, never a crash warning.
  assert.equal(urgent.urgency, 'recommended');
  assert.match(urgent.headline, /still works normally/);
  assert.doesNotMatch(urgent.whyTriggered.join(' '), /out-of-memory|crash/);
  assert.deepEqual(urgent.metrics.at(-1), {
    kind: 'cost',
    label: 'Spend',
    value: '$12.40',
    tone: 'ok',
  });
});

test('compact pill label and strip detail derive from the highest-severity signal', () => {
  const ok = evaluateNativeSessionHealth({ fillPercent: 20, now: NOW });
  assert.equal(formatNativeSessionHealthPillLabel(ok), '');
  assert.equal(formatNativeSessionHealthStripDetail(ok), '');

  const journalCritical = evaluateNativeSessionHealth({ journalBytes: 3072 * MIB, now: NOW });
  assert.equal(formatNativeSessionHealthPillLabel(journalCritical), '3.0 GB');
  assert.equal(formatNativeSessionHealthStripDetail(journalCritical), 'Large session log');

  // Critical journal wins over warn context as highest-severity pill label.
  const journalCriticalContextWarn = evaluateNativeSessionHealth({
    fillPercent: 74,
    journalBytes: 3072 * MIB,
    now: NOW,
  });
  assert.equal(formatNativeSessionHealthPillLabel(journalCriticalContextWarn), '3.0 GB');
  assert.equal(
    formatNativeSessionHealthStripDetail(journalCriticalContextWarn),
    '74% ctx · Large session log',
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
  const evaluation = evaluateNativeSessionHealth({ journalBytes: 3072 * MIB, now: NOW });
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
  assert.match(brief, /- journal 3\.0 GB \(critical\)/);
  assert.match(brief, /farmslot chat read e263ed71/);
  assert.ok(Buffer.byteLength(brief) <= NATIVE_SESSION_HANDOVER_MAX_BYTES);
});

test('the handover quotes the last messages, newest first to fit, inside the same byte cap', () => {
  const recent = recentHandoverMessages([
    { kind: 'user', text: 'dropped' },
    ...['one', 'two', 'three', 'four', 'five'].map((text) => ({ kind: 'assistant', text })),
    { kind: 'tool', text: 'ignored' },
    { kind: 'user', text: ' ' },
    { kind: 'user', text: 'six' },
  ]);
  assert.deepEqual(
    recent.map(({ text }) => text),
    ['one', 'two', 'three', 'four', 'five', 'six'],
  );

  const long = Array.from({ length: 6 }, (_, index) => ({
    role: 'user' as const,
    text: `message ${index} ${'é'.repeat(2000)}`,
  }));
  const brief = buildNativeSessionHandoverBrief(
    {
      id: 'sess',
      cwd: '/repo',
      executionNodeId: 'node',
      runner: 'claude',
      openingPromptSnippet: 'x'.repeat(2000),
    },
    evaluateNativeSessionHealth({ now: 0 }),
    { lanes: [], messages: long },
  );
  assert.ok(Buffer.byteLength(brief) <= NATIVE_SESSION_HANDOVER_MAX_BYTES);
  assert.match(brief, /message 5/);
  assert.doesNotMatch(brief, /message 0/);
  // Quotes give way before the steps that tell the new session what to do.
  assert.match(brief, /## First steps[\s\S]*Keep this session lean/);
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
    journalBytes: 600 * MIB,
    turnCount: 12,
    liveUsage: undefined,
  };
  const metrics = resolveNativeSessionContextFill(session, [event]);
  assert.equal(metrics?.fillPercent, 75);
  assert.equal(metrics?.tone, 'warn');
  assert.equal(metrics?.journalBytes, 600 * MIB);
  assert.equal(metrics?.turnCount, 12);
  // An unchanged retained reading keeps its identity, so cached renders do not churn.
  assert.equal(resolveNativeSessionContextFill(session, [], metrics), metrics);
});
