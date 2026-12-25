import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { deriveNativeSessionAnalytics, type NativeSessionEvent } from '@farmslot/protocol';

import { claudeNativeAdapter } from './claude.js';
import { ClaudeTurnUsageTracker } from './claude-usage.js';
import type { NativeEventInput } from './types.js';

const OPUS = 'claude-opus-5-6';
const HAIKU = 'claude-haiku-5-5';

/** A model's process-lifetime counters as Claude reports them. */
const model = (tokens: number, costUSD: number) => ({
  inputTokens: tokens,
  outputTokens: tokens * 2,
  cacheReadInputTokens: tokens * 10,
  cacheCreationInputTokens: tokens * 3,
  costUSD,
});
const near = (actual: number | null | undefined, expected: number) =>
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) < 1e-9,
    `${actual} is not ${expected}`,
  );
const answer = (session: unknown, subtype = 'success') => ({
  subtype,
  request_id: ClaudeTurnUsageTracker.resumeBaselineRequest.request_id,
  response: { session },
});

test('only the latest parent request can supply context occupancy', () => {
  const tracker = new ClaudeTurnUsageTracker();
  const result = { modelUsage: { [OPUS]: { contextWindow: 200_000 } } };
  tracker.observeAssistantMessage({ id: 'first', model: OPUS, usage: { input_tokens: 190_000 } });
  tracker.observeAssistantMessage({ id: 'first' });
  tracker.observeAssistantMessage({ id: 'child' }, false);
  assert.deepEqual(tracker.observeResult(result)?.context, { used: 190_000, size: 200_000 });
  tracker.observeAssistantMessage({ id: 'second', model: OPUS });
  assert.equal(tracker.observeResult(result)?.context, undefined);
});

test('cumulative result totals become per-turn cost and model usage', () => {
  const tracker = new ClaudeTurnUsageTracker();
  const turns = [
    { total_cost_usd: 6.94, modelUsage: { [OPUS]: model(100, 6.94) } },
    { total_cost_usd: 8.27, modelUsage: { [OPUS]: model(150, 8.2), [HAIKU]: model(5, 0.07) } },
    { total_cost_usd: 9.26, modelUsage: { [OPUS]: model(180, 9.19), [HAIKU]: model(5, 0.07) } },
  ].map((frame) => {
    const usage = tracker.observeResult({ ...frame, usage: { input_tokens: 7, output_tokens: 1 } });
    tracker.resetTurn();
    return usage;
  });

  [6.94, 1.33, 0.99].forEach((cost, index) => near(turns[index]?.costUsd, cost));
  near(
    turns.reduce((sum, turn) => sum + (turn?.costUsd ?? 0), 0),
    9.26,
  );
  // `usage` is already per turn and passes through.
  assert.deepEqual(
    turns.map((turn) => turn?.inputTokens),
    [7, 7, 7],
  );
  const second = turns[1]?.modelUsage;
  assert.equal(second?.[OPUS]?.inputTokens, 50);
  assert.equal(second?.[OPUS]?.outputTokens, 100);
  assert.equal(second?.[OPUS]?.cacheRead, 500);
  assert.equal(second?.[OPUS]?.cacheCreation, 150);
  assert.equal(second?.[OPUS]?.totalTokens, 800);
  near(second?.[OPUS]?.costUsd, 1.26);
  near(second?.[OPUS]?.providerReportedCostUsd, 1.26);
  near(second?.[HAIKU]?.costUsd, 0.07);
  assert.deepEqual(Object.keys(turns[2]?.modelUsage ?? {}), [OPUS], 'an idle model is left out');
});

test('a counter that restarts counts in full, and a zero error frame keeps the baseline', () => {
  const tracker = new ClaudeTurnUsageTracker();
  tracker.observeResult({ total_cost_usd: 9, modelUsage: { [OPUS]: model(100, 9) } });
  const failed = tracker.observeResult({ total_cost_usd: 0, modelUsage: {}, is_error: true });
  assert.equal(failed?.costUsd, 0);
  assert.equal(failed?.modelUsage, undefined);
  const next = tracker.observeResult({
    total_cost_usd: 10,
    modelUsage: { [OPUS]: model(110, 10) },
  });
  near(next?.costUsd, 1);
  assert.equal(next?.modelUsage?.[OPUS]?.inputTokens, 10);

  // Tokens fell while the cost did not: the whole model row restarted.
  const restarted = tracker.observeResult({
    total_cost_usd: 2,
    modelUsage: { [OPUS]: model(20, 12) },
  });
  near(restarted?.costUsd, 2);
  assert.equal(restarted?.modelUsage?.[OPUS]?.inputTokens, 20);
  near(restarted?.modelUsage?.[OPUS]?.costUsd, 12);
});

test('a resumed process counts only what it adds to the totals it restored', () => {
  for (const [label, restored] of [
    ['clean exit restores the last total', 100.74],
    ['a crash restores an older save', 77.5],
    ['nothing was saved', 0],
  ] as const) {
    const tracker = new ClaudeTurnUsageTracker(true);
    const session = {
      total_cost_usd: restored,
      model_usage: restored ? { [OPUS]: model(1000, restored) } : {},
    };
    assert.equal(tracker.observeResumeBaseline(answer(session)), true, label);
    const first = tracker.observeResult({
      total_cost_usd: restored + 0.83,
      modelUsage: { [OPUS]: model(restored ? 1010 : 10, restored + 0.83) },
    });
    near(first?.costUsd, 0.83);
    assert.equal(first?.modelUsage?.[OPUS]?.inputTokens, 10, label);
    near(first?.modelUsage?.[OPUS]?.costUsd, 0.83);
  }
});

test('without a baseline answer, the first resumed turn is estimated and becomes the baseline', () => {
  const rejected = () => {
    const tracker = new ClaudeTurnUsageTracker(true);
    assert.equal(tracker.observeResumeBaseline({ request_id: 'farmslot-initialize' }), false);
    assert.equal(tracker.observeResumeBaseline(answer(undefined, 'error')), true);
    return tracker;
  };
  // model(n) holds 16n tokens, so this turn holds 10 of the 1000 units.
  const usage = { input_tokens: 160, output_tokens: 0 };
  const frame = (units: number, cost: number) => ({
    total_cost_usd: cost,
    usage,
    modelUsage: { [OPUS]: model(units, cost) },
  });

  const tracker = rejected();
  // A zero error frame does not make zero the baseline.
  assert.equal(tracker.observeResult({ total_cost_usd: 0, modelUsage: {} }), undefined);
  const first = tracker.observeResult(frame(1000, 100));
  near(first?.costUsd, 1);
  assert.equal(first?.costEstimated, true, 'the total is not presented as reported');
  assert.equal(first?.modelUsage, undefined);
  // An answer after a result is too late to describe the start.
  tracker.observeResumeBaseline(answer({ total_cost_usd: 0, model_usage: {} }));
  // The next reading covers a turn that came without one, so that turn is not estimated.
  const silent = tracker.observeResult({ usage });
  assert.deepEqual([silent?.costUsd, silent?.costEstimated], [undefined, undefined]);
  const next = tracker.observeResult(frame(1020, 102));
  near(next?.costUsd, 2);
  assert.equal(next?.costEstimated, undefined);

  // A process that started from zero holds only this turn: the estimate is the exact cost.
  near(rejected().observeResult(frame(10, 0.83))?.costUsd, 0.83);
  // With nothing to estimate from, the total still says that it is not exact.
  const blind = rejected().observeResult({ total_cost_usd: 100, usage });
  assert.deepEqual([blind?.costUsd, blind?.costEstimated], [0, true]);
});

/** Claude's own accounting: totals span the process, and `--resume` restores RESTORED_USD. */
const cli = `#!${process.execPath}
const resumed = process.argv.includes('--resume');
const session_id = process.argv[process.argv.indexOf(resumed ? '--resume' : '--session-id') + 1];
const send = m => process.stdout.write(JSON.stringify(m) + '\\n');
let total = resumed ? Number(process.env.RESTORED_USD) : 0;
const usage = () => ({'${OPUS}':{inputTokens:Math.round(total*100),outputTokens:0,costUSD:total}});
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.type === 'control_request') {
  const response = m.request.subtype === 'get_usage'
   ? {session:{total_cost_usd:total,model_usage:usage()}} : {};
  return send({type:'control_response',response:{request_id:m.request_id,subtype:'success',response}});
 }
 send({...m,session_id});
 if (String(m.message.content).startsWith('/compact'))
  return send({type:'result',session_id,subtype:'success',is_error:false});
 total += 1.5;
 send({type:'result',session_id,subtype:'success',is_error:false,total_cost_usd:total,
  usage:{input_tokens:150,output_tokens:0},modelUsage:usage()});
});
`;

async function runTurns(
  t: TestContext,
  executable: string,
  cwd: string,
  options: { resumeSessionId?: string; restored?: number; compactFirst?: boolean },
) {
  const events: NativeEventInput[] = [];
  const session = await claudeNativeAdapter.start(
    {
      cwd,
      executable,
      env: { ...process.env, RESTORED_USD: String(options.restored ?? 0) },
      ...(options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {}),
    },
    (event) => events.push(event),
  );
  t.after(() => session.close());
  // Sent before the baseline answer can arrive. This CLI answers without a boundary.
  if (options.compactFirst) {
    assert.ok(session.compact);
    await assert.rejects(session.compact('keep the plan'));
  }
  for (let turn = 1; turn <= 3; turn += 1) {
    await session.send(`turn ${turn}`, `cmd-${turn}`);
    const deadline = Date.now() + 5_000;
    while (events.filter((event) => event.type === 'turn.completed').length < turn) {
      assert(Date.now() < deadline, 'Claude turn timed out');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  await session.close();
  return { id: session.nativeSessionId, events };
}

test('the adapter reports the true session cost over turns, a clean resume and a crash', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'farmslot-claude-cost-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const executable = join(cwd, 'claude');
  await writeFile(executable, cli, { mode: 0o700 });

  const first = await runTurns(t, executable, cwd, {});
  // The clean exit saved $4.50. The next process is killed at $9.00, so the third restores $4.50.
  const second = await runTurns(t, executable, cwd, { resumeSessionId: first.id, restored: 4.5 });
  const third = await runTurns(t, executable, cwd, {
    resumeSessionId: first.id,
    restored: 4.5,
    compactFirst: true,
  });

  const events = [first, second, third]
    .flatMap((run) => run.events)
    .map(
      (event, index): NativeSessionEvent => ({
        ...event,
        sequence: index + 1,
        sessionId: 'session-1',
        generation: 'gen-1',
        at: '2026-12-22T00:00:00.000Z',
      }),
    );
  const costs = events
    .filter((event) => event.type === 'turn.completed')
    .map((event) => event.usage?.costUsd);
  assert.deepEqual(costs, Array(9).fill(1.5));
  const analytics = deriveNativeSessionAnalytics({
    session: { runner: 'claude', state: 'idle' },
    events,
  });
  assert.equal(analytics.costUsd, 13.5);
  assert.equal(analytics.costSource, 'reported');
});
