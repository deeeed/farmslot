import assert from 'node:assert/strict';
import test from 'node:test';

import {
  activeNativeChildLanes,
  canRollOverNativeSession,
  describeNativeSessionRollover,
  type NativeSessionRollover,
  type NativeSessionRolloverRequest,
  planNativeSessionRollover,
  runNativeSessionRollover,
  StaleNativeSessionRolloverError,
} from '../src/native-session-models/session-rollover.js';
import type { NativeSessionInfo, NativeSessionSendResult } from '../src/rpc/native-session.js';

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
  journalBytes: 640 * MIB,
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
  const receipts: Array<Omit<NativeSessionSendResult, 'commandId'>> = [];
  const request: NativeSessionRolloverRequest = async <T>(method: string, params: unknown) => {
    calls.push([method, params]);
    const refusal = refuse.get(method);
    if (refusal) throw new Error(refusal);
    if (method === ALL[1]) {
      const { commandId } = params as { commandId: string };
      const receipt = receipts.shift() ?? { state: 'accepted', submitted: true, accepted: true };
      return { commandId, ...receipt } as T;
    }
    const reserved = (params as { sessionId: string }).sessionId;
    return { session: session(reserved, started) } as T;
  };
  return {
    calls,
    request,
    refuse,
    receipts,
    started,
    methods: () => calls.map(([method]) => method),
  };
}

const ALL = [
  'native.session.ensure',
  'native.session.send',
  'native.session.close',
  'native.session.rename',
];

const run = (
  plan: NativeSessionRollover,
  request: NativeSessionRolloverRequest,
  newId: () => string = ids(),
  current: () => NativeSessionInfo | undefined = () => plan.source,
) => runNativeSessionRollover(plan, { request, newId, current, wait: async () => {} });

test('a rollover carries the launch settings, then briefs, closes the old session and moves the name', async () => {
  const inventory = [SOURCE, lane('a', 'running'), lane('b', 'closed'), lane('c', 'failed')];
  const plan = planNativeSessionRollover(SOURCE, inventory, ids(), NOW);
  const { calls, request } = gateway();
  const successor = await run(plan, request);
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
  assert.match(plan.brief, /journal 640 MB/);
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
    await assert.rejects(run(plan, host.request), /: timed out$/);
    assert.deepEqual(host.methods(), ALL.slice(0, index + 1), method);
    host.refuse.clear();
    const failed = host.calls.length;
    const successor = await run(plan, host.request);
    assert.equal(successor.id, 'id-2', method);
    // Every attempt first checks the successor is still there, under the same reserved ID.
    // and until the old one closed, that the runner still has the handover.
    const rest = ALL.slice(index === 3 ? 3 : 1);
    assert.deepEqual(host.methods().slice(failed), [ALL[0], ...rest], method);
    assert.deepEqual(host.calls[failed], host.calls[0], method);
    assert.deepEqual(host.calls.at(index - 4), host.calls[failed - 1], method);
  }
});

test('a successor that failed to start keeps the old session, and the next try reserves another ID', async () => {
  const plan = planNativeSessionRollover(SOURCE, [], ids(), NOW);
  const host = gateway(new Map(), { state: 'failed', error: 'login expired' });
  await assert.rejects(
    run(plan, host.request, () => 'fresh'),
    /could not start, and this one stays open: login expired/,
  );
  assert.deepEqual(host.methods(), [ALL[0]]);
  const next = await run(plan, gateway().request);
  assert.equal(next.id, 'fresh');
});

test('the old session stays open until the runner took the handover', async () => {
  const plan = planNativeSessionRollover(SOURCE, [], ids(), NOW);
  const host = gateway();
  const pending = { state: 'unknown', submitted: true, accepted: false } as const;
  host.receipts.push(...Array.from({ length: 30 }, () => pending));
  await assert.rejects(
    run(plan, host.request),
    /This one stays open: the runner has not taken it yet/,
  );
  assert.equal(host.methods().includes(ALL[2]!), false);
  // The same command reads its receipt again, so the runner never gets the handover twice.
  host.receipts.push(pending);
  await run(plan, host.request);
  const sent = host.calls.filter(([method]) => method === ALL[1]).map(([, params]) => params);
  assert.equal(new Set(sent.map((params) => JSON.stringify(params))).size, 1);
  // It took a while, so the new session is checked once more before the old one closes.
  assert.deepEqual(host.methods().slice(-3), [ALL[0], ...ALL.slice(2)]);
});

test('a handover the runner failed keeps the old session, and the next try sends a new command', async () => {
  const plan = planNativeSessionRollover(SOURCE, [], ids(), NOW);
  const host = gateway();
  host.receipts.push({ state: 'failed', submitted: true, accepted: true });
  await assert.rejects(
    run(plan, host.request, () => 'again'),
    /the runner did not complete it/,
  );
  assert.deepEqual(host.methods(), ALL.slice(0, 2));
  await run(plan, host.request);
  assert.equal((host.calls[3]![1] as { commandId: string }).commandId, 'again');
});

test('a successor that ended before a retry is replaced before the old session closes', async () => {
  const plan = planNativeSessionRollover(SOURCE, [], ids(), NOW);
  const host = gateway(new Map([[ALL[2]!, 'busy']]));
  await assert.rejects(run(plan, host.request), /could not be closed: busy/);
  host.refuse.clear();
  host.started.state = 'closed';
  await assert.rejects(
    run(plan, host.request, () => 'fresh'),
    /could not start/,
  );
  delete host.started.state;
  const from = host.calls.length;
  assert.equal((await run(plan, host.request)).id, 'fresh');
  assert.deepEqual(host.methods().slice(from), ALL);
});

test('a new session that ended while its runner took the handover keeps the old one open', async () => {
  const plan = planNativeSessionRollover(SOURCE, [], ids(), NOW);
  const host = gateway();
  host.receipts.push({ state: 'unknown', submitted: true, accepted: false });
  await assert.rejects(
    runNativeSessionRollover(plan, {
      request: host.request,
      newId: ids(),
      current: () => SOURCE,
      wait: async () => void (host.started.state = 'closed'),
    }),
    /could not start, and this one stays open/,
  );
  assert.equal(host.methods().includes(ALL[2]!), false);
});

test('a handover turn that failed after a failed close is sent again before the old session closes', async () => {
  const plan = planNativeSessionRollover(SOURCE, [], ids(), NOW);
  const host = gateway(new Map([[ALL[2]!, 'busy']]));
  await assert.rejects(run(plan, host.request), /could not be closed/);
  host.refuse.clear();
  host.receipts.push({ state: 'failed', submitted: true, accepted: true });
  const from = host.calls.length;
  await assert.rejects(run(plan, host.request), /did not complete it/);
  assert.deepEqual(host.methods().slice(from), ALL.slice(0, 2));
});

test('a source restarted or changed since the plan is never closed by it', async () => {
  for (const change of [
    { generation: 'gen-2' },
    { approvalMode: 'bypass' },
    { approvalModePending: 'ask' },
  ] as const) {
    let now: NativeSessionInfo = SOURCE;
    const plan = planNativeSessionRollover(SOURCE, [], ids(), NOW);
    const host = gateway();
    const request: NativeSessionRolloverRequest = (method, params) => {
      // It changes while the handover is on its way.
      if (method === ALL[1]) now = { ...SOURCE, ...change };
      return host.request(method, params);
    };
    await assert.rejects(
      run(plan, request, ids(), () => now),
      StaleNativeSessionRolloverError,
    );
    assert.deepEqual(host.methods(), ALL.slice(0, 2), JSON.stringify(change));
    await assert.rejects(
      run(plan, request, ids(), () => now),
      StaleNativeSessionRolloverError,
    );
    assert.equal(host.calls.length, 2, 'a retry of it starts nothing');
  }
});

test('an unconfirmed tool policy refuses the rollover', () => {
  assert.throws(
    () => planNativeSessionRollover({ ...SOURCE, approvalModePending: 'ask' }, [], ids(), NOW),
    /Tool approvals are unconfirmed/,
  );
});

test('the parent link comes from the inventory, and the model asked for is the model shown', () => {
  const { hierarchy, model: _, ...fromHost } = SOURCE;
  const plan = planNativeSessionRollover(fromHost, [SOURCE], ids(), NOW);
  assert.deepEqual(plan.params.hierarchy, hierarchy);
  assert.equal(plan.params.model, 'opus-observed');
  assert.match(describeNativeSessionRollover(fromHost, []).target, /opus-observed$/);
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
  assert.equal(summary.title, 'Replace session "lead"?');
  assert.equal(summary.target, '/repo on node-a · claude · opus');
  assert.equal(summary.journal, '640.0 MB');
  const text = summary.consequences.join('\n');
  assert.match(text, /current turn and queued messages stop/);
  assert.match(text, /1 open child lane keeps running/);
  assert.doesNotMatch(text, /environment/);
  const custom = describeNativeSessionRollover({ ...SOURCE, customEnvironment: true }, []);
  assert.match(
    custom.consequences.join('\n'),
    /own environment values, which the new session does not get/,
  );
  const idle = describeNativeSessionRollover(session('12345678-x'), []);
  assert.equal(idle.title, 'Replace session "12345678"?');
  assert.doesNotMatch(idle.consequences.join('\n'), /turn|lane|name/);
});

test('nothing is sent or closed on behalf of a session no longer followed, and a retry continues', async () => {
  for (const [lost, done] of [
    [ALL[0], 1],
    [ALL[1], 2],
  ] as const) {
    let now: NativeSessionInfo | undefined = SOURCE;
    const plan = planNativeSessionRollover(SOURCE, [], ids(), NOW);
    const host = gateway();
    const request: NativeSessionRolloverRequest = (method, params) => {
      if (method === lost) now = undefined;
      return host.request(method, params);
    };
    await assert.rejects(
      run(plan, request, ids(), () => now),
      /paused.*It stays open/,
    );
    assert.deepEqual(host.methods(), ALL.slice(0, done), lost);
    assert.equal((await run(plan, host.request)).id, 'id-2');
  }
});

test('a tool policy changed while the new session starts keeps the handover back', async () => {
  let now: NativeSessionInfo = SOURCE;
  const plan = planNativeSessionRollover(SOURCE, [], ids(), NOW);
  const host = gateway();
  const request: NativeSessionRolloverRequest = (method, params) => {
    now = { ...SOURCE, approvalModePending: 'ask' };
    return host.request(method, params);
  };
  await assert.rejects(
    run(plan, request, ids(), () => now),
    StaleNativeSessionRolloverError,
  );
  assert.deepEqual(host.methods(), [ALL[0]]);
});

test('a new session restarted since is asked for the same handover, and must complete it', async () => {
  const plan = planNativeSessionRollover(SOURCE, [], ids(), NOW);
  const host = gateway(new Map([[ALL[2]!, 'busy']]));
  await assert.rejects(run(plan, host.request), /could not be closed/);
  host.refuse.clear();
  host.started.generation = 'gen-2';
  // Queued, moved to the new run, taken by it, and done.
  host.receipts.push(
    { state: 'pending', queued: true, submitted: false, accepted: false },
    { state: 'accepted', submitted: true, accepted: true },
    { state: 'completed', submitted: true, accepted: true },
  );
  await run(plan, host.request);
  const commands = host.calls
    .filter(([method]) => method === ALL[1])
    .map(([, params]) => (params as { commandId: string }).commandId);
  assert.deepEqual(commands, ['id-1', 'id-1', 'id-1', 'id-1']);

  // Restarted while its runner took the handover: the receipt no longer counts.
  const slow = planNativeSessionRollover(SOURCE, [], ids(), NOW);
  const other = gateway();
  other.receipts.push({ state: 'unknown', submitted: true, accepted: false });
  await assert.rejects(
    runNativeSessionRollover(slow, {
      request: other.request,
      newId: ids(),
      current: () => SOURCE,
      wait: async () => void (other.started.generation = 'gen-2'),
    }),
    /the new session was restarted/,
  );
  assert.equal(other.methods().includes(ALL[2]!), false);
});

test('a new session replaced after the old one closed still gets the handover', async () => {
  const plan = planNativeSessionRollover(SOURCE, [], ids(), NOW);
  const host = gateway(new Map([[ALL[3]!, 'name is taken']]));
  await assert.rejects(run(plan, host.request), /could not take the name/);
  host.refuse.clear();
  host.started.state = 'closed';
  await assert.rejects(
    run(plan, host.request, () => 'fresh'),
    /could not start/,
  );
  delete host.started.state;
  const from = host.calls.length;
  // The old session is closed for good, so it no longer has to be followed.
  const successor = await run(plan, host.request, ids(), () => undefined);
  assert.equal(successor.id, 'fresh');
  assert.deepEqual(host.methods().slice(from), [ALL[0], ALL[1], ALL[3]]);
});

test('a source that closed though the answer was lost is not closed again, and the name still moves', async () => {
  const plan = planNativeSessionRollover(SOURCE, [], ids(), NOW);
  const host = gateway(new Map([[ALL[2]!, 'timed out']]));
  await assert.rejects(run(plan, host.request), /could not be closed: timed out/);
  const from = host.calls.length;
  await run(plan, host.request, ids(), () => ({ ...SOURCE, state: 'closed' }));
  assert.deepEqual(host.methods().slice(from), [ALL[0], ALL[3]]);
});

test('a rollover to another runner replaces the whole selection and says where the chat goes', () => {
  const target = {
    runner: 'codex',
    model: 'gpt-next',
    effort: 'medium',
    profile: { profileId: 'codex-work', accountContextId: 'ctx-codex' },
    modes: ['default'] as const,
  };
  const { params, brief } = planNativeSessionRollover(SOURCE, [SOURCE], ids(), NOW, {
    target,
    messages: [
      { role: 'user', text: 'fix the\nlogin' },
      { role: 'assistant', text: 'Login fixed.' },
    ],
  });
  assert.deepEqual(params, {
    sessionId: 'id-2',
    executionNodeId: 'node-a',
    cwd: '/repo',
    runner: 'codex',
    model: 'gpt-next',
    effort: 'medium',
    profileId: 'codex-work',
    accountContextId: 'ctx-codex',
    continuesSessionId: 'old',
    mode: 'default',
    approvalMode: 'ask',
    observableWork: true,
    hierarchy: SOURCE.hierarchy,
  });
  assert.match(
    brief,
    /## Recent messages, oldest first\n- User: fix the login\n- Assistant: Login fixed\./,
  );

  // What the target leaves out is the new runner's default, never the source's setting.
  const bare = planNativeSessionRollover(SOURCE, [], ids(), NOW, { target: { runner: 'codex' } });
  assert.equal('model' in bare.params || 'effort' in bare.params, false);
  assert.equal('profileId' in bare.params, false);

  const summary = describeNativeSessionRollover(SOURCE, [SOURCE], target);
  assert.equal(summary.title, 'Continue "lead" on codex?');
  assert.match(summary.target, /codex · gpt-next · account codex-work$/);
  assert.match(summary.consequences.join('\n'), /quotes the last messages.*\n.*no plan mode/);
});

test('a target that could not start is dropped only once no session is left of it', async () => {
  const attempt = async (code: string | undefined, close: string | undefined) => {
    const rollover = planNativeSessionRollover(SOURCE, [SOURCE], ids(), NOW, {
      target: { runner: 'codex' },
    });
    const failed = (message: string, errorCode?: string) =>
      Promise.reject(Object.assign(new Error(message), errorCode ? { code: errorCode } : {}));
    const closed: unknown[] = [];
    const request: NativeSessionRolloverRequest = (method, params) => {
      if (method === ALL[0]) return failed('no such program', code);
      closed.push([method, params]);
      return failed('close failed', close);
    };
    const error = await run(rollover, request).catch((cause: unknown) => cause);
    assert.match(String(error), /no such program/);
    // Only the reserved session is ever closed here, never the chat being continued.
    const reserved = { sessionId: 'id-2', executionNodeId: 'node-a' };
    assert.deepEqual(closed, code ? [[ALL[2], reserved]] : []);
    return error instanceof StaleNativeSessionRolloverError;
  };
  assert.equal(await attempt('NATIVE_SESSION_ERROR', 'NOT_FOUND'), true);
  // The session may be starting still, so a retry has to go on with it.
  assert.equal(await attempt('NATIVE_SESSION_ERROR', undefined), false);
  assert.equal(await attempt(undefined, 'NOT_FOUND'), false);

  const { request } = gateway(new Map(), { state: 'failed', error: 'login expired' });
  const plan = planNativeSessionRollover(SOURCE, [], ids(), NOW, { target: { runner: 'codex' } });
  await assert.rejects(run(plan, request), StaleNativeSessionRolloverError);
});

test('a refused target drops the plan, so another one can be chosen', async () => {
  const rollover = planNativeSessionRollover(SOURCE, [SOURCE], ids(), NOW, {
    target: { runner: 'codex' },
  });
  await assert.rejects(
    runNativeSessionRollover(rollover, {
      request: () =>
        Promise.reject(Object.assign(new Error('not permitted'), { code: 'INVALID_PARAMS' })),
      newId: ids(),
      current: () => SOURCE,
      wait: async () => {},
    }),
    (error: unknown) =>
      error instanceof StaleNativeSessionRolloverError &&
      /was refused, and this one stays open: not permitted/.test(error.message),
  );
});
