import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  advanceIncrementalFromBytes,
  applyClaudeAssistantUsage,
  emptyIncrementalSessionUsageState,
  type IncrementalSessionUsageState,
  runSessionUsage,
  sampleSessionUsageIncremental,
} from './session-usage.js';

function applyClaudeRecord(
  state: IncrementalSessionUsageState,
  record: Record<string, unknown>,
): IncrementalSessionUsageState {
  if (record.type !== 'assistant') return state;
  const message = record.message as Record<string, unknown>;
  const usage = message.usage as Record<string, number>;
  const next = { ...state, turns: state.turns + 1 };
  next.inputTokens += usage.input_tokens ?? 0;
  next.outputTokens += usage.output_tokens ?? 0;
  next.totalTokens = next.inputTokens + next.outputTokens;
  return next;
}

// Each test uses its own isolated temp dir as HOME so fixture files cannot
// bleed across tests. The original process.env.HOME is restored after each.

function withHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const original = process.env.HOME;
  process.env.HOME = home;
  return fn().finally(() => {
    if (original === undefined) delete process.env.HOME;
    else process.env.HOME = original;
  });
}

function makeTmpDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'farmslot-su-'));
}

// ─── Claude ──────────────────────────────────────────────────────────────────

test('runSessionUsage extracts Claude usage from a JSONL transcript', async () => {
  const home = makeTmpDir();
  const sessionPath = path.join(home, 'claude.jsonl');
  writeFileSync(
    sessionPath,
    JSON.stringify({
      type: 'assistant',
      message: {
        model: 'claude-test',
        usage: {
          input_tokens: 10,
          cache_creation_input_tokens: 20,
          cache_read_input_tokens: 30,
          output_tokens: 4,
        },
      },
    }) + '\n',
  );

  const out = await withHome(home, () =>
    runSessionUsage({
      repo: home,
      slotId: 'slot-1',
      action: 'total',
      forcedPath: sessionPath,
      forcedRunner: 'claude',
    }),
  );

  assert.match(out, /turns=1/);
  assert.match(out, /input_tokens=10/);
  assert.match(out, /cache_creation=20/);
  assert.match(out, /cache_read=30/);
  assert.match(out, /output_tokens=4/);
  // total = input(10) + cache_creation(20) + cache_read(30) + output(4) = 64
  assert.match(out, /total_tokens=64/);
});

test('runSessionUsage total output contains key=value lines parseable by gateway', async () => {
  const home = makeTmpDir();
  const sessionPath = path.join(home, 'session.jsonl');
  writeFileSync(
    sessionPath,
    JSON.stringify({
      type: 'assistant',
      message: {
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 100, output_tokens: 50 },
      },
    }) + '\n',
  );

  const out = await withHome(home, () =>
    runSessionUsage({
      repo: home,
      slotId: 'slot-2',
      action: 'total',
      forcedPath: sessionPath,
      forcedRunner: 'claude',
    }),
  );

  // Header lines
  assert.match(out, /Runner:\s+claude/);
  // key=value lines
  assert.match(out, /model=claude-sonnet-4-6/);
  assert.match(out, /cost_usd=/);
});

test('Claude multi-block messages count once across serialized incremental windows and totals', async (t) => {
  const home = makeTmpDir();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const raw = readFileSync(
    new URL('../test/fixtures/claude-multi-block.jsonl', import.meta.url),
    'utf8',
  );
  const records = raw
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  let state = applyClaudeAssistantUsage(emptyIncrementalSessionUsageState(), records[0]);
  state = JSON.parse(JSON.stringify(state));
  for (const record of records.slice(1)) state = applyClaudeAssistantUsage(state, record);
  assert.equal(state.turns, 2);
  assert.equal(state.inputTokens, 4);
  assert.equal(state.outputTokens, 391);
  assert.equal(state.cacheCreation, 33163);
  assert.equal(state.cacheRead, 79214);
  const file = path.join(home, 'session.jsonl');
  writeFileSync(file, raw);
  const out = await runSessionUsage({
    repo: home,
    slotId: 'fixture',
    action: 'total',
    forcedPath: file,
    forcedRunner: 'claude',
  });
  assert.match(out, /turns=2/);
  assert.match(out, /total_tokens=112772/);
  // Opus 5.5 at $4/$20 input/output and $0.20 cache reads; these writes are stored for an hour,
  // at $8 (twice input), as Claude Code bills them.
  assert.match(out, /cost_usd=0\.2889828/);
});

test('a Claude session that switches models is priced per message', async (t) => {
  const home = makeTmpDir();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sessionPath = path.join(home, 'session.jsonl');
  const reply = (id: string, model: string) =>
    JSON.stringify({
      type: 'assistant',
      message: { id, model, usage: { input_tokens: 1_000_000, output_tokens: 0 } },
    });
  writeFileSync(
    sessionPath,
    [reply('m1', 'claude-haiku-5-5'), reply('m2', 'claude-opus-5-5')].join('\n') + '\n',
  );
  const out = await runSessionUsage({
    repo: home,
    slotId: 'fixture',
    action: 'total',
    forcedPath: sessionPath,
    forcedRunner: 'claude',
  });
  // 1M Haiku 5.5 input at $0.10 plus 1M Opus 5.5 input at $4, not 2M at the first model's rate.
  assert.match(out, /cost_usd=4\.1000/);
});

test('a windowed Claude session prices output and cache per message, once per id, and a model-less message at the last model', async (t) => {
  const home = makeTmpDir();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sessionPath = path.join(home, 'session.jsonl');
  const M = 1_000_000;
  const record = (id: string, timestamp: string, usage: Record<string, number>, model?: string) =>
    JSON.stringify({
      type: 'assistant',
      timestamp,
      message: { id, ...(model ? { model } : {}), usage },
    });
  const all = {
    input_tokens: M,
    output_tokens: M,
    cache_creation_input_tokens: M,
    cache_read_input_tokens: M,
  };
  writeFileSync(
    sessionPath,
    [
      // Before the window: not this run's work.
      record('m0', '2026-11-19T13:00:00Z', { input_tokens: M }, 'claude-opus-5-5'),
      record('m1', '2026-11-19T14:01:00Z', all, 'claude-haiku-5-5'),
      record(
        'm2',
        '2026-11-19T14:02:00Z',
        { output_tokens: M, cache_creation_input_tokens: M, cache_read_input_tokens: M },
        'claude-opus-5-5',
      ),
      // A replayed record of m1 counts once.
      record('m1', '2026-11-19T14:03:00Z', all, 'claude-haiku-5-5'),
      // No model: priced at the most recent model named (Opus).
      record('m3', '2026-11-19T14:04:00Z', { output_tokens: M }),
    ].join('\n') + '\n',
  );
  const out = await runSessionUsage({
    repo: home,
    slotId: 'fixture',
    action: 'total',
    forcedPath: sessionPath,
    forcedRunner: 'claude',
    usageWindow: { startedAt: '2026-11-19T14:00:00Z' },
  });
  // Haiku 0.10 + 0.50 + 0.125 + 0.01; Opus output 20 + write 5 + read 0.2; model-less Opus output 20.
  // Writes without a TTL split bill at the 5-minute rate.
  assert.match(out, /cost_usd=45\.9350/);
});

test('a Claude message recorded before any model is named is priced at the first model named', async (t) => {
  const home = makeTmpDir();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sessionPath = path.join(home, 'session.jsonl');
  writeFileSync(
    sessionPath,
    [
      JSON.stringify({
        type: 'assistant',
        message: { id: 'm1', usage: { input_tokens: 1_000_000 } },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { id: 'm2', model: 'claude-opus-5-5', usage: { input_tokens: 1_000_000 } },
      }),
    ].join('\n') + '\n',
  );
  const out = await runSessionUsage({
    repo: home,
    slotId: 'fixture',
    action: 'total',
    forcedPath: sessionPath,
    forcedRunner: 'claude',
  });
  assert.match(out, /cost_usd=8\.0000/);
});

test('a replayed Claude record does not change the model a later model-less message is priced at', async (t) => {
  const home = makeTmpDir();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sessionPath = path.join(home, 'session.jsonl');
  const M = 1_000_000;
  const record = (id: string, usage: Record<string, number>, model?: string) =>
    JSON.stringify({ type: 'assistant', message: { id, ...(model ? { model } : {}), usage } });
  writeFileSync(
    sessionPath,
    [
      record('m1', { input_tokens: M }, 'claude-haiku-5-5'),
      record('m2', { input_tokens: M }, 'claude-opus-5-5'),
      record('m1', { input_tokens: M }, 'claude-haiku-5-5'),
      record('m3', { output_tokens: M }),
    ].join('\n') + '\n',
  );
  const out = await runSessionUsage({
    repo: home,
    slotId: 'fixture',
    action: 'total',
    forcedPath: sessionPath,
    forcedRunner: 'claude',
  });
  // Haiku input 0.10 + Opus input 4 + model-less output at Opus 20, the replay ignored.
  assert.match(out, /cost_usd=24\.1000/);
});

test('a run window keeps the model named before it for a model-less message inside it', async (t) => {
  const home = makeTmpDir();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sessionPath = path.join(home, 'session.jsonl');
  writeFileSync(
    sessionPath,
    [
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-11-19T13:00:00Z',
        message: { id: 'm0', model: 'claude-opus-5-5', usage: { input_tokens: 1_000_000 } },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-11-19T14:01:00Z',
        message: { id: 'm1', usage: { output_tokens: 1_000_000 } },
      }),
    ].join('\n') + '\n',
  );
  const out = await runSessionUsage({
    repo: home,
    slotId: 'fixture',
    action: 'total',
    forcedPath: sessionPath,
    forcedRunner: 'claude',
    usageWindow: { startedAt: '2026-11-19T14:00:00Z' },
  });
  // Only the in-window output counts, at Opus: 1M x $20.
  assert.match(out, /cost_usd=20\.0000/);
});

test('a Claude message on an unpriced model leaves the session unpriced', async (t) => {
  const home = makeTmpDir();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sessionPath = path.join(home, 'session.jsonl');
  const reply = (id: string, model: string) =>
    JSON.stringify({ type: 'assistant', message: { id, model, usage: { input_tokens: 10 } } });
  writeFileSync(
    sessionPath,
    [reply('m1', 'claude-haiku-5-5'), reply('m2', 'claude-unlisted-9')].join('\n') + '\n',
  );
  const out = await runSessionUsage({
    repo: home,
    slotId: 'fixture',
    action: 'total',
    forcedPath: sessionPath,
    forcedRunner: 'claude',
  });
  assert.doesNotMatch(out, /cost_usd=/);
});

// ─── Codex ────────────────────────────────────────────────────────────────────

test('runSessionUsage does not double-count Codex detail fields', async () => {
  const home = makeTmpDir();
  const sessionPath = path.join(home, 'codex.jsonl');
  writeFileSync(
    sessionPath,
    [
      { type: 'session_meta', payload: { cwd: home, model: 'gpt-6-astra' } },
      {
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 100,
              cached_input_tokens: 70,
              output_tokens: 12,
              reasoning_output_tokens: 5,
              total_tokens: 112,
            },
          },
        },
      },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
  );

  const out = await withHome(home, () =>
    runSessionUsage({
      repo: home,
      slotId: 'slot-3',
      action: 'total',
      forcedPath: sessionPath,
      forcedRunner: 'codex',
    }),
  );

  assert.match(out, /input_tokens=100/);
  assert.match(out, /cache_read=70/);
  assert.match(out, /reasoning_output_tokens=5/);
  // total_tokens comes from total_token_usage.total_tokens directly
  assert.match(out, /total_tokens=112/);
  // 30 uncached at $10, 70 cached at $1, 12 output at $50 per 1M.
  assert.match(out, /cost_usd=0.00097/);
});

test('runSessionUsage estimates GPT-6 Sol session cost', async () => {
  const home = makeTmpDir();
  const sessionPath = path.join(home, 'codex-sol.jsonl');
  writeFileSync(
    sessionPath,
    [
      { type: 'session_meta', payload: { cwd: home, model: 'gpt-6-sol' } },
      {
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 1000, output_tokens: 200 } },
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n') + '\n',
  );

  const out = await withHome(home, () =>
    runSessionUsage({
      repo: home,
      slotId: 'slot-sol',
      action: 'total',
      forcedPath: sessionPath,
      forcedRunner: 'codex',
    }),
  );

  assert.match(out, /model=gpt-6-sol/);
  assert.match(out, /cost_usd=0.0040/);
});

test('runSessionUsage bills GPT-6.1 Sol cached input at the cached rate', async () => {
  const home = makeTmpDir();
  const sessionPath = path.join(home, 'codex-61-sol.jsonl');
  // A five-round reviewer session: almost all of its input came from the prompt cache.
  const usage = {
    input_tokens: 30_199_018,
    cached_input_tokens: 29_199_104,
    output_tokens: 98_880,
  };
  writeFileSync(
    sessionPath,
    [
      { type: 'session_meta', payload: { cwd: home, model: 'gpt-6.1-sol' } },
      {
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { ...usage, total_tokens: 30_297_898 } },
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n') + '\n',
  );

  const out = await withHome(home, () =>
    runSessionUsage({
      repo: home,
      slotId: 'slot-61-sol',
      action: 'total',
      forcedPath: sessionPath,
      forcedRunner: 'codex',
    }),
  );

  assert.match(out, /model=gpt-6.1-sol/);
  // 999,914 uncached at $2, 29,199,104 cached at $0.10, 98,880 output at $10 per 1M.
  assert.match(out, /cost_usd=5.9085/);
});

// ─── Grok ─────────────────────────────────────────────────────────────────────

test('runSessionUsage extracts Grok usage by joining summary to unified log', async () => {
  const home = makeTmpDir();
  const sessionDir = path.join(home, '.grok', 'sessions', 'repo', 'session-1');
  const logDir = path.join(home, '.grok', 'logs');
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  writeFileSync(
    path.join(sessionDir, 'summary.json'),
    JSON.stringify({ info: { id: 'session-1', cwd: home }, current_model_id: 'grok-test' }),
  );
  writeFileSync(
    path.join(logDir, 'unified.jsonl'),
    JSON.stringify({
      sid: 'session-1',
      msg: 'shell.turn.inference_done',
      ctx: {
        prompt_tokens: 200,
        cached_prompt_tokens: 50,
        completion_tokens: 30,
        reasoning_tokens: 7,
      },
    }) + '\n',
  );

  const out = await withHome(home, () =>
    runSessionUsage({
      repo: home,
      slotId: 'slot-4',
      action: 'total',
      forcedPath: sessionDir,
      forcedRunner: 'grok',
    }),
  );

  assert.match(out, /model=grok-test/);
  assert.match(out, /input_tokens=200/);
  assert.match(out, /output_tokens=30/);
  assert.match(out, /cache_read=50/);
  assert.match(out, /reasoning_output_tokens=7/);
  // Grok detail fields (cached, reasoning) are inside prompt/completion; total = prompt+completion
  assert.match(out, /total_tokens=230/);
});

test('runSessionUsage extracts multi-turn and multi-model Grok updates.jsonl usage and exact costUsdTicks', async () => {
  const home = makeTmpDir();
  const sessionDir = path.join(home, '.grok', 'sessions', 'repo', 'grok-v106');
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    path.join(sessionDir, 'summary.json'),
    JSON.stringify({ info: { id: 'grok-v106', cwd: home }, current_model_id: 'grok-4.7-fallback' }),
  );
  writeFileSync(
    path.join(sessionDir, 'updates.jsonl'),
    [
      {
        timestamp: 1796712000,
        method: '_x.ai/session/update',
        params: {
          sessionId: 'grok-v106',
          update: {
            sessionUpdate: 'turn_completed',
            usage: {
              inputTokens: 1_592_178,
              outputTokens: 11_459,
              totalTokens: 1_603_637,
              cachedReadTokens: 1_470_208,
              cacheCreationTokens: 0,
              reasoningTokens: 6_517,
              modelCalls: 23,
              costUsdTicks: 10_477_980_000,
              modelUsage: {
                'grok-4.7-build': {
                  inputTokens: 1_500_000,
                  outputTokens: 10_000,
                  totalTokens: 1_510_000,
                  cachedReadTokens: 1_400_000,
                  cacheCreationTokens: 0,
                  reasoningTokens: 6_000,
                  modelCalls: 20,
                  costUsdTicks: 10_000_000_000,
                },
                'grok-4.7-mini': {
                  inputTokens: 92_178,
                  outputTokens: 1_459,
                  totalTokens: 93_637,
                  cachedReadTokens: 70_208,
                  cacheCreationTokens: 0,
                  reasoningTokens: 517,
                  modelCalls: 3,
                  costUsdTicks: 477_980_000,
                },
              },
            },
          },
          _meta: { eventId: 'ev-1', agentTimestampMs: 1796712000123 },
        },
      },
      {
        timestamp: 1796712100,
        method: '_x.ai/session/update',
        params: {
          sessionId: 'grok-v106',
          update: {
            sessionUpdate: 'turn_completed',
            usage: {
              inputTokens: 500_000,
              outputTokens: 5_000,
              totalTokens: 505_000,
              cachedReadTokens: 400_000,
              cacheCreationTokens: 100,
              reasoningTokens: 2_000,
              modelCalls: 5,
              costUsdTicks: 3_000_000_000,
              modelUsage: {
                'grok-4.7-build': {
                  inputTokens: 500_000,
                  outputTokens: 5_000,
                  totalTokens: 505_000,
                  cachedReadTokens: 400_000,
                  cacheCreationTokens: 100,
                  reasoningTokens: 2_000,
                  modelCalls: 5,
                  costUsdTicks: 3_000_000_000,
                },
              },
            },
          },
          _meta: { eventId: 'ev-2', agentTimestampMs: 1796712100456 },
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n') + '\n',
  );

  const out = await withHome(home, () =>
    runSessionUsage({
      repo: home,
      slotId: 'slot-grok-updates',
      action: 'total',
      forcedPath: sessionDir,
      forcedRunner: 'grok',
    }),
  );

  assert.match(out, /turns=2\n/);
  assert.match(out, /model=grok-4\.7-build\n/);
  assert.match(out, /input_tokens=2092178\n/);
  assert.match(out, /output_tokens=16459\n/);
  assert.match(out, /cache_creation=100\n/);
  assert.match(out, /cache_read=1870208\n/);
  assert.match(out, /reasoning_output_tokens=8517\n/);
  assert.match(out, /total_tokens=2108637\n/);
  assert.match(out, /cost_usd=1\.3477980000\n/);
  assert.match(out, /provider_reported_cost_usd=1\.3477980000\n/);
  const modelUsageLine = out.split('\n').find((line) => line.startsWith('model_usage='));
  assert.ok(modelUsageLine, out);
  assert.deepEqual(JSON.parse(modelUsageLine.slice('model_usage='.length)), {
    'grok-4.7-build': {
      inputTokens: 2_000_000,
      outputTokens: 15_000,
      cacheCreation: 100,
      cacheRead: 1_800_000,
      reasoningOutputTokens: 8_000,
      totalTokens: 2_015_000,
      modelCalls: 25,
      costUsd: 1.3,
      providerReportedCostUsd: 1.3,
    },
    'grok-4.7-mini': {
      inputTokens: 92_178,
      outputTokens: 1_459,
      cacheCreation: 0,
      cacheRead: 70_208,
      reasoningOutputTokens: 517,
      totalTokens: 93_637,
      modelCalls: 3,
      costUsd: 0.047798,
      providerReportedCostUsd: 0.047798,
    },
  });
});

test('runSessionUsage records Grok costIsPartial subtotal without claiming complete cost_usd', async () => {
  const home = makeTmpDir();
  const sessionDir = path.join(home, '.grok', 'sessions', 'repo', 'grok-partial');
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    path.join(sessionDir, 'summary.json'),
    JSON.stringify({ info: { id: 'grok-partial', cwd: home }, current_model_id: 'grok-4.7-build' }),
  );
  writeFileSync(
    path.join(sessionDir, 'updates.jsonl'),
    JSON.stringify({
      timestamp: 1796712200,
      method: '_x.ai/session/update',
      params: {
        sessionId: 'grok-partial',
        update: {
          sessionUpdate: 'turn_completed',
          usage: {
            inputTokens: 10_000,
            outputTokens: 500,
            totalTokens: 10_500,
            costUsdTicks: 2_500_000_000,
            costIsPartial: true,
            modelUsage: {
              'grok-4.7-build': {
                inputTokens: 10_000,
                outputTokens: 500,
                totalTokens: 10_500,
                modelCalls: 2,
                costUsdTicks: 2_500_000_000,
              },
            },
          },
        },
      },
    }) + '\n',
  );

  const out = await withHome(home, () =>
    runSessionUsage({
      repo: home,
      slotId: 'slot-grok-partial',
      action: 'total',
      forcedPath: sessionDir,
      forcedRunner: 'grok',
    }),
  );

  assert.doesNotMatch(out, /^cost_usd=/m);
  assert.match(out, /provider_reported_cost_usd=0\.2500000000\n/);
  assert.match(out, /cost_reason=Grok reported partial cost \(costIsPartial=true\)\n/);
  const modelUsageLine = out.split('\n').find((line) => line.startsWith('model_usage='));
  assert.ok(modelUsageLine, out);
  assert.deepEqual(JSON.parse(modelUsageLine.slice('model_usage='.length))['grok-4.7-build'], {
    inputTokens: 10_000,
    outputTokens: 500,
    cacheCreation: 0,
    cacheRead: 0,
    reasoningOutputTokens: 0,
    totalTokens: 10_500,
    modelCalls: 2,
    costUsd: null,
    providerReportedCostUsd: 0.25,
  });
});

test('runSessionUsage falls back to unified.jsonl when Grok updates.jsonl has no turn_completed usage', async () => {
  const home = makeTmpDir();
  const sessionDir = path.join(home, '.grok', 'sessions', 'repo', 'grok-fallback');
  const logDir = path.join(home, '.grok', 'logs');
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  writeFileSync(
    path.join(sessionDir, 'summary.json'),
    JSON.stringify({ info: { id: 'grok-fallback', cwd: home }, current_model_id: 'grok-4.6' }),
  );
  writeFileSync(
    path.join(sessionDir, 'updates.jsonl'),
    JSON.stringify({
      timestamp: 1796712300,
      method: '_x.ai/session/update',
      params: { sessionId: 'grok-fallback', update: { sessionUpdate: 'auto_compact_completed' } },
    }) + '\n',
  );
  writeFileSync(
    path.join(logDir, 'unified.jsonl'),
    JSON.stringify({
      sid: 'grok-fallback',
      msg: 'shell.turn.inference_done',
      ctx: { prompt_tokens: 400, completion_tokens: 25, cached_prompt_tokens: 100 },
    }) + '\n',
  );

  const out = await withHome(home, () =>
    runSessionUsage({
      repo: home,
      slotId: 'slot-grok-fallback',
      action: 'total',
      forcedPath: sessionDir,
      forcedRunner: 'grok',
    }),
  );

  assert.match(out, /model=grok-4\.6\n/);
  assert.match(out, /total_tokens=425\n/);
});

// ─── Grok auto-discovery ──────────────────────────────────────────────────────

test('runSessionUsage auto-discovers the newest Grok session by repo path', async () => {
  const home = makeTmpDir();
  const repoDir = path.join(home, 'repo');
  mkdirSync(repoDir, { recursive: true });

  const encodedRepo = encodeURIComponent(repoDir);
  const oldDir = path.join(home, '.grok', 'sessions', encodedRepo, 'old-session');
  const newDir = path.join(home, '.grok', 'sessions', encodedRepo, 'new-session');
  const logDir = path.join(home, '.grok', 'logs');
  mkdirSync(oldDir, { recursive: true });
  mkdirSync(newDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });

  writeFileSync(
    path.join(oldDir, 'summary.json'),
    JSON.stringify({ info: { id: 'old-session', cwd: repoDir }, current_model_id: 'grok-old' }),
  );
  writeFileSync(
    path.join(newDir, 'summary.json'),
    JSON.stringify({ info: { id: 'new-session', cwd: repoDir }, current_model_id: 'grok-new' }),
  );

  const oldTime = new Date('2026-01-01T00:00:00Z');
  const newTime = new Date('2026-01-02T00:00:00Z');
  utimesSync(oldDir, oldTime, oldTime);
  utimesSync(newDir, newTime, newTime);

  writeFileSync(
    path.join(logDir, 'unified.jsonl'),
    [
      {
        sid: 'old-session',
        msg: 'shell.turn.inference_done',
        ctx: { prompt_tokens: 10, completion_tokens: 1 },
      },
      {
        sid: 'new-session',
        msg: 'shell.turn.inference_done',
        ctx: { prompt_tokens: 40, completion_tokens: 2 },
      },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
  );

  const out = await withHome(home, () =>
    runSessionUsage({ repo: repoDir, slotId: 'slot-5', action: 'total' }),
  );

  assert.match(out, /Session:\s+new-session/);
  assert.match(out, /Runner:\s+grok/);
  assert.match(out, /model=grok-new/);
  assert.match(out, /total_tokens=42/);
});

// ─── Cursor ───────────────────────────────────────────────────────────────────

test('runSessionUsage extracts Cursor usage from headless JSON stdout', async () => {
  const home = makeTmpDir();
  const sessionPath = path.join(home, 'cursor.json');
  writeFileSync(
    sessionPath,
    JSON.stringify({
      type: 'result',
      usage: { inputTokens: 300, outputTokens: 40, cacheReadTokens: 12, cacheWriteTokens: 8 },
    }),
  );

  const out = await withHome(home, () =>
    runSessionUsage({
      repo: home,
      slotId: 'slot-6',
      action: 'total',
      forcedPath: sessionPath,
      forcedRunner: 'cursor',
    }),
  );

  assert.match(out, /input_tokens=300/);
  assert.match(out, /output_tokens=40/);
  assert.match(out, /cache_creation=8/);
  assert.match(out, /cache_read=12/);
  assert.match(out, /total_tokens=340/);
});

test('runSessionUsage prices Cursor JSON and stream-json transcripts per model while keeping fast/auto unpriced', async () => {
  const home = makeTmpDir();
  const singleJson = path.join(home, 'cursor-opus.json');
  writeFileSync(
    singleJson,
    JSON.stringify({
      type: 'result',
      model: 'claude-opus-5-5-high',
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheReadTokens: 500_000,
        cacheWriteTokens: 200_000,
        reasoningTokens: 40_000,
      },
    }),
  );

  const opusOut = await withHome(home, () =>
    runSessionUsage({
      repo: home,
      slotId: 'slot-cursor-opus',
      action: 'total',
      forcedPath: singleJson,
      forcedRunner: 'cursor',
    }),
  );
  // 1M * $4 + 0.1M * $20 + 0.5M * $0.20 + 0.2M * $5 = $7.10
  assert.match(opusOut, /model=claude-opus-5-5-high\n/);
  assert.match(opusOut, /reasoning_output_tokens=40000\n/);
  assert.match(opusOut, /cost_usd=7\.1000000000\n/);
  const opusModelLine = opusOut.split('\n').find((line) => line.startsWith('model_usage='));
  assert.ok(opusModelLine, opusOut);
  assert.deepEqual(JSON.parse(opusModelLine.slice('model_usage='.length)), {
    'claude-opus-5-5-high': {
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      cacheCreation: 200_000,
      cacheRead: 500_000,
      reasoningOutputTokens: 40_000,
      totalTokens: 1_100_000,
      modelCalls: 1,
      costUsd: 7.1,
    },
  });

  // NDJSON stream-json: model on system/init, final usage on result.
  const streamResult = path.join(home, 'cursor-stream-result.jsonl');
  writeFileSync(
    streamResult,
    [
      { type: 'system', subtype: 'init', model: 'cursor-grok-4.6-high' },
      {
        type: 'result',
        usage: {
          inputTokens: 500_000,
          outputTokens: 100_000,
          cacheReadTokens: 200_000,
          cacheWriteTokens: 0,
          reasoningTokens: 25_000,
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  const grokCursorOut = await withHome(home, () =>
    runSessionUsage({
      repo: home,
      slotId: 'slot-cursor-stream',
      action: 'total',
      forcedPath: streamResult,
      forcedRunner: 'cursor',
    }),
  );
  // 0.5M * $2 + 0.1M * $6 + 0.2M * $0.50 = $1.70
  assert.match(grokCursorOut, /model=cursor-grok-4\.6-high\n/);
  assert.match(grokCursorOut, /cost_usd=1\.7000000000\n/);

  // NDJSON stream-json: model_call fallback without a result row (multi-model).
  const streamModelCalls = path.join(home, 'cursor-stream-calls.jsonl');
  writeFileSync(
    streamModelCalls,
    [
      { type: 'system', subtype: 'init', model: 'composer-2.5' },
      {
        type: 'usage',
        subtype: 'model_call',
        model: 'composer-2.5',
        usage: { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0 },
      },
      {
        type: 'usage',
        subtype: 'model_call',
        model: 'composer-2.5-fast',
        usage: { inputTokens: 500_000, outputTokens: 50_000, cacheReadTokens: 0 },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  const callsOut = await withHome(home, () =>
    runSessionUsage({
      repo: home,
      slotId: 'slot-cursor-calls',
      action: 'total',
      forcedPath: streamModelCalls,
      forcedRunner: 'cursor',
    }),
  );
  // composer-2.5: 1M * $0.50 + 0.1M * $2.50 = $0.75
  // composer-2.5-fast: 0.5M * $3 + 0.05M * $15 = $2.25 -> total $3.00
  assert.match(callsOut, /turns=2\n/);
  assert.match(callsOut, /model=composer-2\.5\n/);
  assert.match(callsOut, /cost_usd=3\.0000000000\n/);
  const callsModelLine = callsOut.split('\n').find((line) => line.startsWith('model_usage='));
  assert.ok(callsModelLine, callsOut);
  assert.equal(
    JSON.parse(callsModelLine.slice('model_usage='.length))['composer-2.5'].costUsd,
    0.75,
  );
  assert.equal(
    JSON.parse(callsModelLine.slice('model_usage='.length))['composer-2.5-fast'].costUsd,
    2.25,
  );

  // Unverified -fast variant and auto must stay unpriced with explicit cost_reason.
  for (const unpricedModel of ['gpt-5.6-sol-high-fast', 'auto']) {
    const unpricedPath = path.join(home, `cursor-${unpricedModel}.json`);
    writeFileSync(
      unpricedPath,
      JSON.stringify({
        type: 'result',
        model: unpricedModel,
        usage: { inputTokens: 100_000, outputTokens: 10_000 },
      }),
    );
    const unpricedOut = await withHome(home, () =>
      runSessionUsage({
        repo: home,
        slotId: `slot-${unpricedModel}`,
        action: 'total',
        forcedPath: unpricedPath,
        forcedRunner: 'cursor',
      }),
    );
    assert.doesNotMatch(unpricedOut, /^cost_usd=/m, unpricedModel);
    assert.match(
      unpricedOut,
      new RegExp(`cost_reason=No reference API price for model ${unpricedModel}`),
    );
  }
});

// ─── Snapshot / report round-trip ─────────────────────────────────────────────

test('runSessionUsage snapshot then report emits delta key=value lines', async () => {
  const home = makeTmpDir();
  const sessionPath = path.join(home, 'session.jsonl');

  writeFileSync(
    sessionPath,
    JSON.stringify({
      type: 'assistant',
      message: { model: 'claude-test', usage: { input_tokens: 5, output_tokens: 2 } },
    }) + '\n',
  );

  // Take a snapshot
  const snapOut = await withHome(home, () =>
    runSessionUsage({
      repo: home,
      slotId: 'slot-7',
      action: 'snapshot',
      forcedPath: sessionPath,
      forcedRunner: 'claude',
    }),
  );
  assert.match(snapOut, /Snapshot saved:/);

  // Append a second turn to simulate more work
  writeFileSync(
    sessionPath,
    [
      JSON.stringify({
        type: 'assistant',
        message: { model: 'claude-test', usage: { input_tokens: 5, output_tokens: 2 } },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { model: 'claude-test', usage: { input_tokens: 10, output_tokens: 3 } },
      }),
    ].join('\n') + '\n',
  );

  // Report should show the delta (second turn only)
  const reportOut = await withHome(home, () =>
    runSessionUsage({
      repo: home,
      slotId: 'slot-7',
      action: 'report',
      forcedPath: sessionPath,
      forcedRunner: 'claude',
    }),
  );

  assert.match(reportOut, /Snapshot:/);
  assert.match(reportOut, /turns=1/);
  assert.match(reportOut, /input_tokens=10/);
  assert.match(reportOut, /output_tokens=3/);
});

// ─── Error cases ──────────────────────────────────────────────────────────────

test('runSessionUsage throws when no session exists for repo', async () => {
  const home = makeTmpDir();
  const repoDir = path.join(home, 'empty-repo');
  mkdirSync(repoDir, { recursive: true });

  await assert.rejects(
    () =>
      withHome(home, () => runSessionUsage({ repo: repoDir, slotId: 'slot-8', action: 'total' })),
    /No Claude, Codex, or Grok session found/,
  );
});

test('runSessionUsage throws when report is called without a prior snapshot', async () => {
  const home = makeTmpDir();
  const sessionPath = path.join(home, 'session.jsonl');
  writeFileSync(
    sessionPath,
    JSON.stringify({
      type: 'assistant',
      message: { model: 'claude-test', usage: { input_tokens: 1, output_tokens: 1 } },
    }) + '\n',
  );

  await assert.rejects(
    () =>
      withHome(home, () =>
        runSessionUsage({
          repo: home,
          slotId: 'slot-9',
          action: 'report',
          forcedPath: sessionPath,
          forcedRunner: 'claude',
        }),
      ),
    /No snapshot found/,
  );
});

test('advanceIncrementalFromBytes skips a record too large for even the widened window', () => {
  // Direct-window test so the skip path is exercised without a 16MiB fixture.
  const giant = Buffer.from(`{"type":"assistant","pad":"${'x'.repeat(200)}"`, 'utf8');
  const skipped = advanceIncrementalFromBytes(
    emptyIncrementalSessionUsageState(),
    giant,
    applyClaudeRecord,
    {
      startOffset: 0,
      fileSize: giant.length + 50,
      mtimeMs: 1,
      filePath: '/tmp/x.jsonl',
      maxWindow: giant.length,
    },
  );
  assert.equal(skipped.offset, giant.length, 'offset advances so sampling makes progress');
  assert.equal(skipped.skippingOversizedRecord, true);
  assert.equal(skipped.skippedOversizedRecords, 1);
  // Skipping one record must not disable accounting for the rest of the run.
  assert.equal(skipped.integrityFailureReason, undefined);

  // The next window closes the giant record and carries a countable one.
  const rest = Buffer.from(
    `}\n${JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 10, output_tokens: 2 } } })}\n`,
    'utf8',
  );
  const resumed = advanceIncrementalFromBytes(skipped, rest, applyClaudeRecord, {
    startOffset: giant.length,
    fileSize: giant.length + rest.length,
    mtimeMs: 2,
    filePath: '/tmp/x.jsonl',
    maxWindow: 1024,
  });
  assert.equal(resumed.turns, 1);
  assert.equal(resumed.totalTokens, 12);
  assert.equal(resumed.skippedOversizedRecords, 1);
  assert.equal(resumed.integrityFailureReason, undefined);
});

test('sampleSessionUsageIncremental widens the read to count a record over one window', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'incr-oversize-'));
  const file = path.join(dir, 'session.jsonl');
  // One giant line > 1MiB with no newline, then a valid record.
  const giant = `{"type":"assistant","message":{"usage":{"input_tokens":1,"output_tokens":1},"pad":"${'x'.repeat(1024 * 1024)}"}}`;
  const good = JSON.stringify({
    type: 'assistant',
    message: { usage: { input_tokens: 10, output_tokens: 2 } },
  });
  writeFileSync(file, `${giant}\n${good}\n`, 'utf8');
  let state = emptyIncrementalSessionUsageState();
  const first = await sampleSessionUsageIncremental({
    filePath: file,
    prior: state,
    applyRecord: applyClaudeRecord,
  });
  // The >1MiB record carries usage, so the read widens once instead of skipping it.
  state = first.nextState;
  assert.equal(state.turns, 2);
  assert.equal(state.totalTokens, 2 + 12);
  assert.equal(state.skippedOversizedRecords, undefined);
  assert.equal(state.integrityFailureReason, undefined);
});

test('sampleSessionUsageIncremental bounds bytes read per sample', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'incr-bound-'));
  const file = path.join(dir, 'session.jsonl');
  // Many short lines totaling > 1MB so a single sample cannot ingest all bytes.
  const line = JSON.stringify({
    type: 'assistant',
    message: { usage: { input_tokens: 1, output_tokens: 1 } },
  });
  const row = `${line}\n`;
  const target = 1024 * 1024 + 50_000;
  const reps = Math.ceil(target / row.length);
  writeFileSync(file, row.repeat(reps), 'utf8');
  const first = await sampleSessionUsageIncremental({
    filePath: file,
    prior: emptyIncrementalSessionUsageState(),
    applyRecord: applyClaudeRecord,
  });
  assert.ok(first.nextState.offset > 0);
  assert.ok(
    first.nextState.offset <= 1024 * 1024 + row.length,
    `offset ${first.nextState.offset} should be bounded near 1MiB window`,
  );
  assert.ok((first.turns ?? 0) > 0);
  // Second sample continues from offset (more turns accumulate).
  const second = await sampleSessionUsageIncremental({
    filePath: file,
    prior: first.nextState,
    applyRecord: applyClaudeRecord,
  });
  assert.ok((second.turns ?? 0) > (first.turns ?? 0));
});

test('sampleSessionUsageIncremental preserves incomplete trailing JSONL across polls', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'incr-usage-'));
  const file = path.join(dir, 'session.jsonl');
  const line = (a: number, b: number) =>
    JSON.stringify({
      type: 'assistant',
      message: { usage: { input_tokens: a, output_tokens: b } },
    });
  const line1 = line(10, 2);
  const line2 = line(5, 1);
  writeFileSync(file, `${line1}\n`, 'utf8');
  const first = await sampleSessionUsageIncremental({
    filePath: file,
    prior: emptyIncrementalSessionUsageState(),
    applyRecord: applyClaudeRecord,
  });
  assert.equal(first.turns, 1);
  const mid = Math.floor(line2.length / 2);
  appendFileSync(file, line2.slice(0, mid), 'utf8');
  const midSample = await sampleSessionUsageIncremental({
    filePath: file,
    prior: first.nextState,
    applyRecord: applyClaudeRecord,
  });
  assert.equal(midSample.turns, 1);
  assert.equal(midSample.nextState.offset, first.nextState.offset);
  appendFileSync(file, `${line2.slice(mid)}\n`, 'utf8');
  const second = await sampleSessionUsageIncremental({
    filePath: file,
    prior: midSample.nextState,
    applyRecord: applyClaudeRecord,
  });
  assert.equal(second.turns, 2);
});

test('a transcript replaced in place is caught even when it regrows past the old offset', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'incr-replace-'));
  const file = path.join(dir, 'session.jsonl');
  const line = (i: number, o: number) =>
    JSON.stringify({
      type: 'assistant',
      message: { usage: { input_tokens: i, output_tokens: o } },
    });
  writeFileSync(file, `${line(10, 2)}\n`, 'utf8');
  const first = await sampleSessionUsageIncremental({
    filePath: file,
    prior: emptyIncrementalSessionUsageState(),
    applyRecord: applyClaudeRecord,
  });
  assert.equal(first.turns, 1);

  // Replaced, not appended: same path, and it grows past where counting had reached, so
  // every check but identity passes while the counters belong to a different session.
  const replacement = path.join(dir, 'other.jsonl');
  writeFileSync(replacement, `${line(1, 1)}\n${line(2, 2)}\n${line(3, 3)}\n`, 'utf8');
  renameSync(replacement, file);

  const after = await sampleSessionUsageIncremental({
    filePath: file,
    prior: { ...first.nextState, baselineCaptured: true },
    applyRecord: applyClaudeRecord,
  });
  assert.equal(after.availability, 'unavailable');
  assert.match(
    after.nextState.integrityFailureReason ?? '',
    /changed after budget accounting began/,
  );
});
