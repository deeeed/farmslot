import assert from 'node:assert/strict';
import test from 'node:test';

import {
  activeNativeChildLanes,
  canRollOverNativeSession,
  describeNativeSessionRollover,
  type NativeSessionRolloverRequest,
  planNativeSessionRollover,
  runNativeSessionRollover,
} from '../src/native-session-models/session-rollover.js';
import type { NativeSessionInfo } from '../src/rpc/native-session.js';

const MIB = 1024 * 1024;
const NOW = Date.parse('2026-12-22T12:00:00.000Z');

function session(id: string, extra: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id,
    generation: 'gen-1',
    hostPid: 1,
    runner: 'claude',
    nativeSessionId: `ns-${id}`,
    ownerPrincipalId: 'owner',
    executionNodeId: 'node-a',
    accountContextId: 'ctx',
    cwd: '/repo',
    executable: 'claude',
    version: '1',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    capabilities: {
      modes: ['default', 'plan'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
    ...extra,
  };
}

const lane = (id: string, state: NativeSessionInfo['state'], parentExecutionNodeId = 'node-a') =>
  session(id, {
    state,
    hierarchy: { parentSessionId: 'old', parentExecutionNodeId, laneLabel: `lane ${id}` },
  });

const SOURCE = session('old', {
  name: 'lead',
  mode: 'plan',
  model: 'opus',
  observedModel: 'opus-observed',
  effort: 'high',
  approvalMode: 'ask',
  profileId: 'work',
  journalBytes: 127 * MIB,
  nativeSessionPath: '/home/me/old.jsonl',
  observableWorkGuidance: true,
  hierarchy: { parentSessionId: 'root', parentExecutionNodeId: 'node-a' },
});

const ids = () => {
  let next = 0;
  return () => `id-${++next}`;
};

type Call = [method: string, params: unknown];
/** A gateway that starts the reserved session and accepts the rest, unless a method is refused. */
function gateway(
  refuse: Map<string, string> = new Map(),
  started: Partial<NativeSessionInfo> = {},
) {
  const calls: Call[] = [];
  const request: NativeSessionRolloverRequest = async <T>(method: string, params: unknown) => {
    calls.push([method, params]);
    const refusal = refuse.get(method);
    if (refusal) throw new Error(refusal);
    const reserved = (params as { sessionId: string }).sessionId;
    return { session: session(reserved, started) } as T;
  };
  return { calls, request, refuse, methods: () => calls.map(([method]) => method) };
}

const ALL = [
  'native.session.ensure',
  'native.session.send',
  'native.session.close',
  'native.session.rename',
];

test('a rollover carries the launch settings, then briefs, closes the old session and moves the name', async () => {
  const inventory = [SOURCE, lane('a', 'running'), lane('b', 'closed'), lane('c', 'failed')];
  const plan = planNativeSessionRollover(SOURCE, inventory, ids(), NOW);
  const { calls, request } = gateway();
  const successor = await runNativeSessionRollover(plan, request, ids());
  assert.equal(successor.id, 'id-2');
  const target = { sessionId: 'id-2', executionNodeId: 'node-a' };
  assert.deepEqual(calls, [
    [
      ALL[0],
      {
        sessionId: 'id-2',
        executionNodeId: 'node-a',
        runner: 'claude',
        cwd: '/repo',
        mode: 'plan',
        approvalMode: 'ask',
        model: 'opus',
        effort: 'high',
        profileId: 'work',
        accountContextId: 'ctx',
        hierarchy: SOURCE.hierarchy,
        observableWork: true,
      },
    ],
    [ALL[1], { ...target, commandId: 'id-1', text: plan.brief }],
    [ALL[2], { sessionId: 'old', executionNodeId: 'node-a' }],
    [ALL[3], { ...target, name: 'lead' }],
  ]);
  assert.match(plan.brief, /`old` \("lead"\)/);
  assert.match(plan.brief, /`\/repo` on `node-a`/);
  assert.match(plan.brief, /journal 127 MB/);
  assert.match(plan.brief, /`\/home\/me\/old\.jsonl`/);
  assert.match(plan.brief, /farmslot chat read old/);
  assert.match(plan.brief, /- lane a: `a` on `node-a` \(running\)/);
  assert.doesNotMatch(plan.brief, /lane [bc]/);
});

test('an older journal without a tool policy rolls over as ask, never as the bypass default', () => {
  const { approvalMode: _, ...legacy } = SOURCE;
  assert.equal(planNativeSessionRollover(legacy, [], ids(), NOW).params.approvalMode, 'ask');
});

test('each failed step leaves the old session as said, and a retry continues with the same IDs', async () => {
  for (const [index, method] of ALL.entries()) {
    const plan = planNativeSessionRollover(SOURCE, [], ids(), NOW);
    const host = gateway(new Map([[method, 'timed out']]));
    await assert.rejects(runNativeSessionRollover(plan, host.request, ids()), /: timed out$/);
    assert.deepEqual(host.methods(), ALL.slice(0, index + 1), method);
    host.refuse.clear();
    const failed = host.calls.length;
    const successor = await runNativeSessionRollover(plan, host.request, ids());
    assert.equal(successor.id, 'id-2', method);
    assert.deepEqual(host.methods().slice(failed), ALL.slice(index), method);
    assert.deepEqual(host.calls[failed], host.calls[failed - 1], method);
  }
});

test('a successor that failed to start keeps the old session, and the next try reserves another ID', async () => {
  const plan = planNativeSessionRollover(SOURCE, [], ids(), NOW);
  const host = gateway(new Map(), { state: 'failed', error: 'login expired' });
  await assert.rejects(
    runNativeSessionRollover(plan, host.request, () => 'fresh'),
    /could not start, and this one stays open: login expired/,
  );
  assert.deepEqual(host.methods(), [ALL[0]]);
  const next = await runNativeSessionRollover(plan, gateway().request, ids());
  assert.equal(next.id, 'fresh');
});

test('lanes belong to the session on its own node, and the brief stays bounded with many', () => {
  const lanes = activeNativeChildLanes(SOURCE, [lane('a', 'idle'), lane('b', 'idle', 'node-b')]);
  assert.deepEqual(
    lanes.map((entry) => entry.id),
    ['a'],
  );
  const many = Array.from({ length: 40 }, (_, i) => {
    const child = lane(`${i}`.padStart(36, '0'), 'running');
    return { ...child, hierarchy: { ...child.hierarchy!, laneLabel: 'é'.repeat(200) } };
  });
  const source = { ...SOURCE, openingPromptSnippet: 'x'.repeat(512) };
  const { brief } = planNativeSessionRollover(source, many, ids(), NOW);
  assert.match(brief, /and 28 more/);
  assert.match(brief, /Keep this session lean/);
  assert.ok(Buffer.byteLength(brief) <= 4096);
});

test('only an open session that no run manages can roll over', () => {
  for (const state of ['idle', 'running', 'waiting', 'failed'] as const)
    assert.equal(canRollOverNativeSession({ state }), true, state);
  for (const state of ['closed', 'closing'] as const)
    assert.equal(canRollOverNativeSession({ state }), false, state);
  assert.equal(canRollOverNativeSession({ state: 'idle', workerManaged: true }), false);
});

test('the confirmation names the old session, the target, the size and what stops', () => {
  const summary = describeNativeSessionRollover({ ...SOURCE, state: 'running' }, [
    lane('a', 'running'),
  ]);
  assert.equal(summary.title, 'Roll over "lead"?');
  assert.equal(summary.target, '/repo on node-a · claude · opus-observed');
  assert.equal(summary.journal, '127.0 MB');
  const text = summary.consequences.join('\n');
  assert.match(text, /current turn and queued messages stop/);
  assert.match(text, /1 open child lane keeps running/);
  const idle = describeNativeSessionRollover(session('12345678-x'), []);
  assert.equal(idle.title, 'Roll over "12345678"?');
  assert.doesNotMatch(idle.consequences.join('\n'), /turn|lane|name/);
});
