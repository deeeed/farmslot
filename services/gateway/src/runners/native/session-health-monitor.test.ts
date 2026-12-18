import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeSessionSummary } from '@farmslot/protocol';
import { DEFAULT_NATIVE_SESSION_HEALTH_POLICY } from '@farmslot/protocol/native-session-models';

import {
  isHygieneCandidate,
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
  const journal = planNativeSessionHygiene(summary({ journalBytes: 160 * MIB }), 20, policy, NOW);
  assert.equal(journal?.action, 'handover');
  assert.equal(journal?.evaluation.signals[0]?.kind, 'journal');
});

test('FARMSLOT_NATIVE_HEALTH_POLICY overrides thresholds and rejects unknown keys', () => {
  assert.deepEqual(nativeSessionHealthPolicyFromEnv(undefined), policy);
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
