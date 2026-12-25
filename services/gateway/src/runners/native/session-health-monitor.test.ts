import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ClaudeTurnUsageTracker } from '@farmslot/agent-runtime/native/claude-usage';
import { replayJournal } from '@farmslot/agent-runtime/native/manager/journal-replay';
import { readSession } from '@farmslot/agent-runtime/native/manager/session-control';
import {
  makeState,
  textEvent,
  writeJournal,
} from '@farmslot/agent-runtime/native/manager/session-state.test-support';
import type { NativeSessionSummary } from '@farmslot/protocol';
import { DEFAULT_NATIVE_SESSION_HEALTH_POLICY } from '@farmslot/protocol/native-session-models';

import {
  isHygieneCandidate,
  NativeSessionHealthMonitor,
  nativeSessionHealthPolicyFromEnv,
  planNativeSessionHygiene,
} from './session-health-monitor.js';

const MIB = 1024 * 1024;
const NOW = Date.parse('2026-12-18T12:00:00.000Z');
const policy = DEFAULT_NATIVE_SESSION_HEALTH_POLICY;

function summary(overrides: Partial<NativeSessionSummary> = {}): NativeSessionSummary {
  return {
    id: 'lead',
    generation: 'gen-1',
    hostPid: 1,
    runner: 'claude',
    nativeSessionId: 'native-lead',
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    accountContextId: 'account',
    cwd: '/tmp/repo',
    executable: '/bin/false',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    turnCount: 3,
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

test('only idle standalone sessions with nothing queued are hygiene candidates', () => {
  assert.equal(isHygieneCandidate(summary()), true);
  assert.equal(isHygieneCandidate(summary({ workerManaged: true })), false);
  assert.equal(isHygieneCandidate(summary({ state: 'running' })), false);
  assert.equal(isHygieneCandidate(summary({ queuedCount: 2 })), false);
});

test('the gateway acts on critical only: context compacts natively, journal growth hands over', () => {
  assert.equal(planNativeSessionHygiene(summary(), 80, policy, NOW), undefined);
  const compact = planNativeSessionHygiene(summary(), 90, policy, NOW);
  assert.equal(compact?.action, 'compact');
  assert.equal(compact?.turnKey, 'lead:3');
  const noNative = planNativeSessionHygiene(
    summary({ capabilities: { ...summary().capabilities, contextCompaction: false } }),
    90,
    policy,
    NOW,
  );
  assert.equal(noNative?.action, 'handover');
  const journal = planNativeSessionHygiene(summary({ journalBytes: 2560 * MIB }), 20, policy, NOW);
  assert.equal(journal?.action, 'handover');
  assert.equal(journal?.evaluation.signals[0]?.kind, 'journal');
});

test('critical age or spend alone plans nothing, and never sets the action beside a mere warning', () => {
  for (const contextCompaction of [true, false]) {
    const old = summary({
      journalBytes: 61 * MIB,
      startedAt: new Date(NOW - 100 * 3_600_000).toISOString(),
      liveUsage: {
        sessionKey: 'usage',
        runner: 'claude',
        final: false,
        available: true,
        observedAt: new Date(NOW).toISOString(),
        costUsd: 250,
      },
      capabilities: { ...summary().capabilities, contextCompaction },
    });
    for (const fill of [undefined, 13, 75])
      assert.equal(planNativeSessionHygiene(old, fill, policy, NOW), undefined, `${fill}%`);
    assert.equal(
      planNativeSessionHygiene({ ...old, journalBytes: 600 * MIB }, 13, policy, NOW),
      undefined,
    );
    assert.equal(
      planNativeSessionHygiene(old, 90, policy, NOW)?.action,
      contextCompaction ? 'compact' : 'handover',
    );
  }
});

test('FARMSLOT_NATIVE_HEALTH_POLICY overrides thresholds and rejects unknown keys', () => {
  assert.deepEqual(nativeSessionHealthPolicyFromEnv(undefined), policy);
  const legacy = nativeSessionHealthPolicyFromEnv('{"journalCriticalBytes":209715200}');
  assert.equal(legacy.journalWarnBytes, 50 * MIB);
  assert.equal(legacy.journalCriticalBytes, 200 * MIB);
  const custom = nativeSessionHealthPolicyFromEnv(
    '{"journalWarnBytes":1024,"journalCriticalBytes":2048}',
  );
  assert.equal(custom.journalCriticalBytes, 2048);
  assert.equal(
    planNativeSessionHygiene(summary({ journalBytes: 4096 }), undefined, custom, NOW)?.action,
    'handover',
  );
  assert.throws(
    () => nativeSessionHealthPolicyFromEnv('{"journalMax":1}'),
    /unknown or non-numeric key/,
  );
  assert.throws(() => nativeSessionHealthPolicyFromEnv('[1]'), /JSON object/);
});

test('a context at 95% is compacted at any journal size, age or spend', async (t) => {
  const handoverDir = mkdtempSync(join(tmpdir(), 'native-health-'));
  t.after(() => rmSync(handoverDir, { recursive: true, force: true }));
  const state = makeState();
  t.after(() => rmSync(state.root, { recursive: true, force: true }));
  const check = async (id: string, overrides: Partial<NativeSessionSummary>, used = 190_000) => {
    const session = summary({ id, ...overrides });
    const tracker = new ClaudeTurnUsageTracker();
    const model = 'claude-opus-5-6';
    tracker.observeAssistantMessage({ id: 'tool', model, usage: { input_tokens: 180_000 } });
    tracker.observeAssistantMessage({
      id: 'reply',
      model,
      usage: {
        input_tokens: 500,
        cache_read_input_tokens: used - 1000,
        cache_creation_input_tokens: 400,
        output_tokens: 100,
      },
    });
    const usage = tracker.observeResult({
      usage: { input_tokens: 180_500, output_tokens: 100 },
      modelUsage: { [model]: { inputTokens: 900_000, contextWindow: 200_000 } },
    });
    assert.deepEqual(usage?.context, { used, size: 200_000 });
    // This result falls beyond the old ten-page budget. Replay must index it even after eviction.
    const end = 5_001;
    const journal = writeJournal(state, session, end, (sequence) => {
      const event = textEvent(id, sequence);
      return sequence < end
        ? event
        : { ...event, type: 'turn.completed', status: 'completed', usage };
    });
    state.sessions.set(id, replayJournal(state, journal)!);
    const sent: string[] = [];
    let reads = 0;
    const monitor = new NativeSessionHealthMonitor(
      {
        list: async () => [session],
        read: async (owner, sessionId, after, limit) => {
          reads++;
          return readSession(state, owner, sessionId, after, limit);
        },
        send: async (_owner, _id, _commandId, text) => void sent.push(text),
      },
      { policy, autoCompact: true, handoverDir, ownsLocalHost: () => true, now: () => NOW },
    );
    const [decision] = await monitor.check('owner');
    await monitor.check('owner');
    return { action: decision?.action, sent, reads };
  };

  for (const mib of [49, 51, 160, 3072]) {
    const { action, sent, reads } = await check(`log-${mib}`, { journalBytes: mib * MIB });
    assert.equal(action, 'compact', `${mib} MiB`);
    assert.equal(sent.length, 1, `${mib} MiB`);
    assert.equal(reads, 2, 'one turn page and one indexed sample, even after a second wake');
    assert.match(sent[0]!, /^\/compact/);
  }
  const old = await check('old', { startedAt: new Date(NOW - 100 * 3_600_000).toISOString() });
  assert.equal(old.action, 'compact');
  // Only a critical journal, which compaction leaves behind, gets a brief as well.
  assert.deepEqual(readdirSync(handoverDir).sort(), ['log-3072.md']);

  const lean = await check('lean', { journalBytes: 51 * MIB }, 20_000);
  assert.deepEqual([lean.action, lean.sent.length], [undefined, 0]);
  // A runner that cannot compact is handed over from its list row, without a history read.
  const plain = await check('plain', {
    journalBytes: 3072 * MIB,
    capabilities: { ...summary().capabilities, contextCompaction: false },
  });
  assert.deepEqual([plain.action, plain.sent.length, plain.reads], ['handover', 0, 0]);
  // Age and spend decide nothing, so its context is still read: healthy is left alone, full is not.
  const aged: Partial<NativeSessionSummary> = {
    startedAt: new Date(NOW - 100 * 3_600_000).toISOString(),
    liveUsage: {
      sessionKey: 'usage',
      runner: 'claude',
      final: false,
      available: true,
      observedAt: new Date(NOW).toISOString(),
      costUsd: 250,
    },
    capabilities: { ...summary().capabilities, contextCompaction: false },
  };
  const agedLean = await check('aged-lean', aged, 26_000);
  assert.deepEqual([agedLean.action, agedLean.reads], [undefined, 2]);
  const agedFull = await check('aged-full', aged);
  assert.deepEqual([agedFull.action, agedFull.reads], ['handover', 2]);
  assert.deepEqual(readdirSync(handoverDir).sort(), ['aged-full.md', 'log-3072.md', 'plain.md']);
});
