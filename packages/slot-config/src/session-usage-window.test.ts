import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { runSessionUsage } from './session-usage.js';

const usageWindow = { startedAt: '2026-01-02T00:00:00Z', completedAt: '2026-01-02T01:00:00Z' };

async function fixture(t: test.TestContext, runner: string, records: object[]) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'run-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'session.jsonl');
  const write = (rows: object[]) =>
    writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  await write(records);
  const measure = () =>
    runSessionUsage({
      repo: '',
      slotId: 'fixture',
      action: 'total',
      forcedRunner: runner,
      forcedPath: file,
      usageWindow,
    });
  return { measure, write, file };
}

test('Pi resumed usage retains request costs but excludes prior and later messages and replayed ids', async (t) => {
  const assistant = (id: string, timestamp: string, input: number, cost: number) => ({
    type: 'message',
    id,
    timestamp,
    message: {
      role: 'assistant',
      model: 'fixture',
      usage: {
        input,
        output: input * 2,
        cacheRead: input * 3,
        cacheWrite: input * 4,
        cost: { total: cost },
      },
    },
  });
  const prior = assistant('prior', '2026-01-01T00:01:00Z', 100, 1);
  const warm = assistant('warm', '2026-01-02T00:01:00Z', 10, 0.1);
  const f = await fixture(t, 'pi', [
    prior,
    { ...prior, timestamp: warm.timestamp },
    warm,
    warm,
    assistant('later', '2026-01-03T00:01:00Z', 300, 3),
  ]);
  const output = await f.measure();
  assert.match(output, /turns=1\n/);
  assert.match(output, /input_tokens=10\noutput_tokens=20\ncache_creation=40\ncache_read=30\n/);
  assert.match(output, /cost_usd=0.1000000000/);
  assert.equal(await f.measure(), output, 'Repeated capture is idempotent');
});

test('Codex resumed usage subtracts the pre-run cumulative reading for tokens, cache and cost', async (t) => {
  const reading = (timestamp: string, input: number, output: number) => ({
    type: 'event_msg',
    timestamp,
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: input,
          output_tokens: output,
          cached_input_tokens: input / 2,
          reasoning_output_tokens: output / 2,
          total_tokens: input + output,
        },
      },
    },
  });
  const prior = reading('2026-01-01T00:01:00Z', 100, 200);
  const warm = reading('2026-01-02T00:01:00Z', 120, 240);
  const f = await fixture(t, 'codex', [
    { type: 'session_meta', payload: { model: 'gpt-6-sol' } },
    prior,
    prior,
    warm,
    warm,
    reading('2026-01-03T00:01:00Z', 500, 700),
  ]);
  const output = await f.measure();
  assert.match(
    output,
    /input_tokens=20\noutput_tokens=40\ncache_creation=0\ncache_read=10\nreasoning_output_tokens=20\ntotal_tokens=60\n/,
  );
  // 10 uncached at $2, 10 cached at $0.20, 40 output at $10 per 1M.
  assert.match(output, /cost_usd=0.0004220000/);
  await f.write([prior, reading('2026-01-02T00:01:00Z', 10, 20), warm]);
  await assert.rejects(f.measure, /cumulative usage reset/);
});

test('Claude compaction records and replays preserve the run window without subtracting missing history', async (t) => {
  const prior = {
    type: 'assistant',
    timestamp: '2026-01-01T00:01:00Z',
    message: {
      id: 'prior',
      model: 'claude-opus-5-5',
      usage: { input_tokens: 100, output_tokens: 200 },
    },
  };
  const warm = {
    type: 'assistant',
    timestamp: '2026-01-02T00:01:00Z',
    message: {
      id: 'warm',
      model: 'claude-opus-5-5',
      usage: { input_tokens: 20, output_tokens: 30 },
    },
  };
  const compact = { type: 'system', subtype: 'compact_boundary', timestamp: warm.timestamp };
  const f = await fixture(t, 'claude', [prior, compact, warm, warm]);
  const output = await f.measure();
  assert.match(output, /input_tokens=20\noutput_tokens=30\n/);
  // Removing pre-run history cannot turn a cumulative subtraction negative.
  await f.write([compact, warm, warm]);
  const compacted = await f.measure();
  assert.equal(compacted.split('---')[1], output.split('---')[1]);
  await f.write([{ ...warm, timestamp: undefined }]);
  await assert.rejects(f.measure, /requires timestamped/);
  await f.write([{ ...warm, message: { ...warm.message, id: undefined } }]);
  await assert.rejects(f.measure, /requires assistant message ids/);
});

test('Codex usage-free cancellation notifications are skipped before and inside the run', async (t) => {
  const notification = (timestamp: string) => ({
    type: 'event_msg',
    timestamp,
    payload: { type: 'token_count', info: null },
  });
  const reading = (timestamp: string, total: number) => ({
    type: 'event_msg',
    timestamp,
    payload: {
      type: 'token_count',
      info: { total_token_usage: { input_tokens: total, total_tokens: total } },
    },
  });
  const f = await fixture(t, 'codex', [
    notification('2026-01-01T00:00:00Z'),
    reading('2026-01-01T00:01:00Z', 100),
    notification('2026-01-02T00:00:01Z'),
    reading('2026-01-02T00:00:02Z', 120),
  ]);
  assert.match(await f.measure(), /total_tokens=20\n/);
  await f.write([notification('2026-01-02T00:00:01Z')]);
  await assert.rejects(f.measure, /no cumulative usage evidence/);
});

/** A native journal line as the host writes it: `info` rows, then sequenced events. */
function journalEvent(sequence: number, at: string, event: object) {
  return { event: { generation: 'g1', sequence, at, ...event } };
}

// Verified wire: total = input + output + cache reads; live `agy` reports zero cache writes.
function antigravityTurn(sequence: number, at: string, input: number, cachedWriteTokens = 0) {
  return journalEvent(sequence, at, {
    type: 'turn.completed',
    status: 'completed',
    usage: {
      tokens: {
        inputTokens: input,
        outputTokens: input / 10,
        cachedReadTokens: input * 2,
        cachedWriteTokens,
        thoughtTokens: input / 20,
        totalTokens: input + input / 10 + input * 2,
      },
      context: { used: input, size: 1048576 },
    },
    data: { stopReason: 'end_turn' },
  });
}

const antigravityJournal = [
  { info: { nativeSessionId: '', runner: 'antigravity', model: 'gemini-4-neon-high' } },
  {
    info: { nativeSessionId: 'conversation', runner: 'antigravity' },
    ...journalEvent(1, '2026-01-01T00:00:00Z', {
      type: 'session.started',
      nativeId: 'conversation',
      data: { model: 'gemini-4-neon-high' },
    }),
  },
  antigravityTurn(2, '2026-01-01T00:05:00Z', 100_000),
  journalEvent(3, '2026-01-02T00:10:00Z', {
    type: 'tool.started',
    nativeId: 'call-1',
    tool: { name: 'read_file' },
  }),
  journalEvent(4, '2026-01-02T00:20:00Z', {
    type: 'tool.started',
    nativeId: 'call-2',
    tool: { name: 'run_command' },
  }),
  antigravityTurn(5, '2026-01-02T00:30:00Z', 1_000_000),
  // The host restates journal events on reset; the same sequence is one turn.
  antigravityTurn(5, '2026-01-02T00:30:00Z', 1_000_000),
  // A later relaunch confirms another model; the run's turns keep the model they ran on.
  journalEvent(6, '2026-01-03T00:00:00Z', {
    type: 'session.started',
    nativeId: 'conversation',
    data: { model: 'gemini-4-carbon-high' },
  }),
  antigravityTurn(7, '2026-01-03T00:05:00Z', 300_000),
];

test('Antigravity run usage counts only journal turns inside the run window, priced at the Gemini reference rate', async (t) => {
  const f = await fixture(t, 'antigravity', antigravityJournal);
  const output = await runSessionUsage({
    repo: '',
    slotId: 'fixture',
    action: 'total',
    forcedRunner: 'antigravity',
    forcedPath: f.file,
    usageWindow,
    checklistMarks: [{ stepNumber: 1, label: '1. Read', checkedAt: '2026-01-02T00:15:00Z' }],
  });
  assert.doesNotMatch(output, /Unsupported runner/);
  assert.match(output, /turns=1\nmodel=gemini-4-neon-high\n/);
  assert.match(
    output,
    /input_tokens=1000000\noutput_tokens=100000\ncache_creation=0\ncache_read=2000000\nreasoning_output_tokens=50000\ntotal_tokens=3100000\n/,
  );
  // 1M x $3 + 100K x $15 + 2M x $0.15 per million.
  assert.match(output, /cost_usd=4\.8000000000\n/);
  const toolUsage = JSON.parse(
    output
      .split('\n')
      .find((line) => line.startsWith('tool_usage='))!
      .slice(11),
  );
  assert.equal(toolUsage.toolCalls, 2);
  assert.deepEqual(
    toolUsage.steps.map((step: { segment: string; toolCalls: number; totalTokens: number }) => [
      step.segment,
      step.toolCalls,
      step.totalTokens,
    ]),
    [
      ['before-first-mark', 1, 0],
      ['after-last-mark', 1, 3_100_000],
    ],
  );
  assert.equal(await f.measure().then((again) => again.split('\n')[4]), output.split('\n')[4]);
});

test('Antigravity session totals keep tokens of unpriced models and of unreported turns explicit', async (t) => {
  const f = await fixture(t, 'antigravity', [
    { info: { nativeSessionId: 'conversation', model: 'gemini-pro-orchestrator' } },
    antigravityTurn(1, '2026-01-02T00:30:00Z', 1_000),
  ]);
  const total = () =>
    runSessionUsage({
      repo: '',
      slotId: 'fixture',
      action: 'total',
      forcedRunner: 'antigravity',
      forcedPath: f.file,
    });
  const unpriced = await total();
  assert.match(unpriced, /turns=1\nmodel=gemini-pro-orchestrator\ninput_tokens=1000\n/);
  assert.doesNotMatch(unpriced, /cost_usd=/);
  assert.match(unpriced, /cost_reason=No reference API price for model gemini-pro-orchestrator/);

  await f.write([
    { info: { nativeSessionId: 'conversation', model: 'gemini-4-neon-preview-v2' } },
    antigravityTurn(1, '2026-01-02T00:30:00Z', 1_000),
  ]);
  const unknownSuffix = await total();
  assert.match(unknownSuffix, /model=gemini-4-neon-preview-v2\ninput_tokens=1000\n/);
  assert.doesNotMatch(unknownSuffix, /cost_usd=/);
  assert.match(
    unknownSuffix,
    /cost_reason=No reference API price for model gemini-4-neon-preview-v2/,
  );

  await f.write([antigravityJournal[0], antigravityTurn(1, '2026-01-02T00:30:00Z', 1_000, 10)]);
  const writes = await total();
  assert.match(writes, /cache_creation=10\n/);
  assert.doesNotMatch(writes, /cost_usd=/);
  assert.match(writes, /cost_reason=Antigravity cache-write token semantics are unverified/);

  await f.write([
    ...antigravityJournal.slice(0, 3),
    journalEvent(3, '2026-01-01T00:06:00Z', { type: 'turn.completed', status: 'failed' }),
  ]);
  const partial = await total();
  assert.match(partial, /turns=2\n/);
  assert.match(partial, /input_tokens=100000\n/);
  assert.match(partial, /cost_reason=1 of 2 turns reported no token usage/);

  await f.write([
    antigravityJournal[0],
    journalEvent(1, '2026-01-01T00:06:00Z', { type: 'turn.completed', status: 'completed' }),
  ]);
  await assert.rejects(total(), /Antigravity journal records no turn usage/);

  await f.write([
    ...antigravityJournal.slice(0, 3),
    { info: { nativeSessionId: 'another-conversation' } },
  ]);
  await assert.rejects(total(), /more than one conversation/);
});

test(
  'an Antigravity receipt takes its totals, line count and step split from one journal read',
  { timeout: 10_000 },
  async (t) => {
    // A FIFO yields its bytes to one reader only: if a second read attempts to open it, the
    // watchdog opens the write end briefly so the blocked reader receives EOF and fails cleanly
    // instead of hanging the process until node:test's outer watchdog expires.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'antigravity-fifo-'));
    const fifo = path.join(dir, 'host.journal');
    const unblockFifoReader = async () => {
      try {
        const handle = await open(fifo, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK);
        await handle.close();
      } catch {
        // No reader was waiting or the FIFO was already removed.
      }
    };
    t.after(async () => {
      await unblockFifoReader();
      await rm(dir, { recursive: true, force: true });
    });
    execFileSync('mkfifo', [fifo]);
    const written = writeFile(
      fifo,
      antigravityJournal.map((row) => JSON.stringify(row)).join('\n') + '\n',
    );
    let secondReadBlocked = false;
    const watchdog = setTimeout(() => {
      secondReadBlocked = true;
      void unblockFifoReader();
    }, 3_000);
    watchdog.unref();
    let output: string;
    try {
      output = await runSessionUsage({
        repo: '',
        slotId: 'fixture',
        action: 'total',
        forcedRunner: 'antigravity',
        forcedPath: fifo,
        usageWindow,
        checklistMarks: [{ stepNumber: 1, label: '1. Read', checkedAt: '2026-01-02T00:15:00Z' }],
      });
      await written;
    } finally {
      clearTimeout(watchdog);
    }
    assert.equal(secondReadBlocked, false, 'receipt attempted a second read of the journal');
    assert.match(output, /Lines: {4}9\n/);
    assert.match(output, /total_tokens=3100000\n/);
    const line = output.split('\n').find((row) => row.startsWith('tool_usage='));
    assert.ok(line, output);
    const steps: Array<{ totalTokens: number }> = JSON.parse(line.slice(11)).steps;
    assert.equal(
      steps.reduce((sum, step) => sum + step.totalTokens, 0),
      3_100_000,
    );
  },
);

test('Grok run usage counts only updates.jsonl turns inside the run window and deduplicates eventId', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'grok-window-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    path.join(root, 'summary.json'),
    JSON.stringify({ info: { id: 'grok-win-1', cwd: root }, current_model_id: 'grok-4.7-build' }),
  );
  const turn = (eventId: string, at: string, inputTokens: number, ticks: number) => ({
    timestamp: Math.floor(Date.parse(at) / 1000),
    method: '_x.ai/session/update',
    params: {
      sessionId: 'grok-win-1',
      update: {
        sessionUpdate: 'turn_completed',
        usage: {
          inputTokens,
          outputTokens: 100,
          totalTokens: inputTokens + 100,
          cachedReadTokens: Math.floor(inputTokens / 2),
          reasoningTokens: 40,
          modelCalls: 2,
          costUsdTicks: ticks,
          modelUsage: {
            'grok-4.7-build': {
              inputTokens,
              outputTokens: 100,
              totalTokens: inputTokens + 100,
              cachedReadTokens: Math.floor(inputTokens / 2),
              reasoningTokens: 40,
              modelCalls: 2,
              costUsdTicks: ticks,
            },
          },
        },
      },
      _meta: { eventId, agentTimestampMs: Date.parse(at) },
    },
  });
  const warmTurn = turn('ev-warm', '2026-01-02T00:30:00Z', 50_000, 1_500_000_000);
  await writeFile(
    path.join(root, 'updates.jsonl'),
    [
      turn('ev-prior', '2026-01-01T23:59:00Z', 100_000, 3_000_000_000),
      warmTurn,
      warmTurn,
      turn('ev-later', '2026-01-02T02:00:00Z', 200_000, 6_000_000_000),
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );

  const output = await runSessionUsage({
    repo: '',
    slotId: 'fixture',
    action: 'total',
    forcedRunner: 'grok',
    forcedPath: root,
    usageWindow,
  });

  assert.match(output, /turns=1\nmodel=grok-4\.7-build\n/);
  assert.match(output, /input_tokens=50000\noutput_tokens=100\n/);
  assert.match(output, /total_tokens=50100\n/);
  assert.match(output, /cost_usd=0\.1500000000\n/);
  assert.match(output, /provider_reported_cost_usd=0\.1500000000\n/);
});

test('Antigravity run usage attributes child transcript and lifecycle deltas to their exact run windows', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'antigravity-subagent-usage-'));
  const prevHome = process.env.HOME;
  process.env.HOME = root;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    await rm(root, { recursive: true, force: true });
  });
  const childId = '55555555-6666-4777-8888-999999999999';
  const childDir = path.join(root, '.gemini', 'antigravity-cli', 'brain', childId);
  await mkdir(childDir, { recursive: true });
  const childTranscript = path.join(childDir, 'transcript.jsonl');
  await writeFile(
    childTranscript,
    [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-07T00:15:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 100_000,
        cache_read_tokens: 0,
        output_tokens: 10_000,
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-07T00:45:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 50_000,
        cache_read_tokens: 0,
        output_tokens: 5_000,
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  const journalPath = path.join(root, 'parent.journal');
  await writeFile(
    journalPath,
    [
      {
        info: { nativeSessionId: 'parent-1', model: 'gemini-4-neon-high' },
        event: {
          type: 'session.started',
          sequence: 1,
          generation: 'g1',
          at: '2026-12-07T00:00:00Z',
          data: { model: 'gemini-4-neon-high' },
        },
      },
      {
        event: {
          type: 'turn.completed',
          sequence: 2,
          generation: 'g1',
          at: '2026-12-07T00:10:00Z',
          usage: {
            tokens: {
              inputTokens: 200_000,
              outputTokens: 20_000,
              cachedReadTokens: 0,
              totalTokens: 220_000,
            },
          },
        },
      },
      {
        event: {
          type: 'tool.completed',
          sequence: 3,
          generation: 'g1',
          at: '2026-12-07T00:12:00Z',
          nativeId: 'call_spawn_child',
          tool: {
            name: 'invoke_subagent',
            status: 'completed',
            output: `Created the following subagent:\n${JSON.stringify({
              conversationId: '55555555-6666-4777-8888-999999999999',
              logAbsoluteUri: `file://${childTranscript}`,
            })}`,
          },
        },
      },
      {
        event: {
          type: 'turn.completed',
          sequence: 4,
          generation: 'g1',
          at: '2026-12-07T00:40:00Z',
          usage: {
            tokens: {
              inputTokens: 40_000,
              outputTokens: 4_000,
              cachedReadTokens: 0,
              totalTokens: 44_000,
            },
          },
        },
      },
      // Late ACP poll snapshot arrives in Window 2 with cumulative usage for BOTH steps;
      // receipts must prefer the child transcript's step timestamps over the late poll time.
      {
        event: {
          type: 'subagent.completed',
          sequence: 5,
          generation: 'g1',
          at: '2026-12-07T00:48:00Z',
          subagent: {
            id: '55555555-6666-4777-8888-999999999999',
            childSessionId: '55555555-6666-4777-8888-999999999999',
            transcriptPath: childTranscript,
            model: 'gemini-4-neon-high',
            usage: {
              inputTokens: 150_000,
              outputTokens: 15_000,
              tokens: 165_000,
              usageIncludedInParent: false,
            },
          },
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );

  // Full session total = parent (240k in + 24k out) + child steps 1+2 (150k in + 15k out) = 390k in + 39k out = 429k.
  const fullOutput = await runSessionUsage({
    repo: '',
    slotId: 'fixture',
    action: 'total',
    forcedRunner: 'antigravity',
    forcedPath: journalPath,
  });
  assert.match(fullOutput, /input_tokens=390000\noutput_tokens=39000\n/);
  assert.match(fullOutput, /total_tokens=429000\n/);

  // Window 1 [00:00, 00:30]: parent turn 1 (220k) + child step 1 (110k) = 330k.
  const win1Output = await runSessionUsage({
    repo: '',
    slotId: 'fixture',
    action: 'total',
    forcedRunner: 'antigravity',
    forcedPath: journalPath,
    usageWindow: { startedAt: '2026-12-07T00:00:00Z', completedAt: '2026-12-07T00:30:00Z' },
  });
  assert.match(win1Output, /input_tokens=300000\noutput_tokens=30000\n/);
  assert.match(win1Output, /total_tokens=330000\n/);

  // Window 2 [00:30, 01:00]: parent turn 2 (44k) + child step 2 (55k) = 99k (no double-charge from window 1).
  // Also verify explicit profile `home` parameter resolves child transcripts even when process.env.HOME differs.
  process.env.HOME = path.join(root, 'other-home');
  const win2Output = await runSessionUsage({
    repo: '',
    slotId: 'fixture',
    action: 'total',
    forcedRunner: 'antigravity',
    forcedPath: journalPath,
    home: root,
    usageWindow: { startedAt: '2026-12-07T00:30:00Z', completedAt: '2026-12-07T01:00:00Z' },
  });
  assert.match(win2Output, /input_tokens=90000\noutput_tokens=9000\n/);
  assert.match(win2Output, /total_tokens=99000\n/);
});
