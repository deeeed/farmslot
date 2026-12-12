// Minimal guards: one record shape per adapter, and the counter's segmentation. Real-transcript
// results are in the PR, not here.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import {
  type ChecklistMark,
  countToolUsage,
  createLiveToolUsage,
  measureToolUsage,
  mergeToolUsage,
  readNativeJournal,
} from './index.js';
import { OPENAI_PRICING } from './prices.js';

let dir = '';
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'tool-usage-'));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function jsonl(name: string, records: unknown[]): Promise<string> {
  const file = path.join(dir, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  return file;
}

const t = (second: number) => new Date(Date.UTC(2026, 10, 15, 13, 0, second)).toISOString();

test('pi: toolCall blocks, toolResult completion, per-message tokens', async () => {
  const file = await jsonl('pi.jsonl', [
    {
      type: 'message',
      id: 'a',
      timestamp: t(1),
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'c1', name: 'bash' }],
        usage: { input: 10, output: 2, cacheRead: 3, cacheWrite: 1 },
      },
    },
    {
      type: 'message',
      id: 'b',
      timestamp: t(2),
      message: { role: 'toolResult', toolCallId: 'c1' },
    },
  ]);
  const usage = await measureToolUsage({ runner: 'pi', sessionPath: file });
  assert.deepEqual(usage.toolCallsByName, { bash: 1 });
});

test('claude: tool_use counted once across repeated records', async () => {
  const assistant = {
    type: 'assistant',
    timestamp: t(1),
    message: {
      id: 'm1',
      content: [{ type: 'tool_use', id: 'u1', name: 'Bash' }],
      usage: { input_tokens: 5 },
    },
  };
  const file = await jsonl('claude.jsonl', [assistant, assistant]);
  const usage = await measureToolUsage({ runner: 'claude', sessionPath: file });
  assert.equal(usage.toolCalls, 1);
});

test('claude: a Haiku 5.5 session is priced from its rate card', () => {
  const live = createLiveToolUsage('claude')!;
  live.append(
    Buffer.from(
      `${JSON.stringify({
        type: 'assistant',
        timestamp: t(1),
        message: {
          id: 'm1',
          model: 'claude-haiku-5-5',
          content: [{ type: 'tool_use', id: 'u1', name: 'Bash' }],
          usage: {
            input_tokens: 1_000_000,
            output_tokens: 1_000_000,
            cache_creation_input_tokens: 1_000_000,
            cache_read_input_tokens: 1_000_000,
          },
        },
      })}\n`,
    ),
  );
  // $0.10 input + $0.50 output + $0.125 cache write + $0.01 cache read, per million tokens.
  assert.equal(live.summary([])!.costUsd?.toFixed(3), '0.735');
});

// Claude Code stores its prompt cache for an hour; those writes bill at twice the input rate.
test('claude: an Opus 5.5 message bills hour-long cache writes at twice input', () => {
  const live = createLiveToolUsage('claude')!;
  live.append(
    Buffer.from(
      `${JSON.stringify({
        type: 'assistant',
        timestamp: t(1),
        message: {
          id: 'm1',
          model: 'claude-opus-5-5',
          content: [{ type: 'tool_use', id: 'u1', name: 'Bash' }],
          usage: {
            input_tokens: 1_000_000,
            output_tokens: 1_000_000,
            cache_creation_input_tokens: 3_000_000,
            cache_read_input_tokens: 1_000_000,
            cache_creation: {
              ephemeral_5m_input_tokens: 1_000_000,
              ephemeral_1h_input_tokens: 2_000_000,
            },
          },
        },
      })}\n`,
    ),
  );
  // $4 input + $20 output + 1M x $5 (5-minute) + 2M x $8 (hour) + $0.20 cache read.
  assert.equal(live.summary([])!.costUsd?.toFixed(2), '45.20');
});

test('codex: executed items win over the code-mode exec wrapper', async () => {
  const file = await jsonl('codex.jsonl', [
    {
      type: 'response_item',
      timestamp: t(1),
      payload: { type: 'custom_tool_call', call_id: 'x', name: 'exec' },
    },
    {
      type: 'event_msg',
      timestamp: t(2),
      payload: { type: 'item_completed', item: { type: 'CommandExecution', id: 'e1' } },
    },
    {
      type: 'event_msg',
      timestamp: t(3),
      payload: { type: 'item_completed', item: { type: 'FileChange', id: 'e2' } },
    },
    {
      type: 'event_msg',
      timestamp: t(3),
      payload: { type: 'item_completed', item: { type: 'AgentMessage', id: 'e3' } },
    },
  ]);
  const usage = await measureToolUsage({ runner: 'codex', sessionPath: file });
  assert.deepEqual(usage.toolCallsByName, { commandExecution: 1, fileChange: 1 });
});

test('codex: older rollouts count *_call response items', async () => {
  const file = await jsonl('codex-old.jsonl', [
    {
      type: 'response_item',
      timestamp: t(1),
      payload: { type: 'function_call', call_id: 'x', name: 'shell' },
    },
  ]);
  const usage = await measureToolUsage({ runner: 'codex', sessionPath: file });
  assert.deepEqual(usage.toolCallsByName, { shell: 1 });
});

test('grok: events.jsonl tool_started', async () => {
  await jsonl('grok/s1/events.jsonl', [
    { ts: t(1), type: 'tool_started', tool_name: 'grep' },
    { ts: t(2), type: 'tool_completed', tool_name: 'grep', tool_call_id: 'g1' },
  ]);
  await jsonl('home/.grok/logs/unified.jsonl', []);
  const usage = await measureToolUsage({
    runner: 'grok',
    sessionPath: path.join(dir, 'grok/s1'),
    home: path.join(dir, 'home'),
  });
  assert.deepEqual(usage.toolCallsByName, { grep: 1 });
});

test('cursor: tool_use without times counts as untimed', async () => {
  const file = await jsonl('cursor.jsonl', [
    { role: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } },
  ]);
  const usage = await measureToolUsage({ runner: 'cursor', sessionPath: file });
  assert.equal(usage.untimedToolCalls, 1);
  assert.equal(usage.toolCalls, 1);
  assert.match(usage.stepsUnavailable ?? '', /no call times/);
  const marked = await measureToolUsage({ runner: 'cursor', sessionPath: file, marks });
  assert.deepEqual(marked.steps, []);
  assert.equal(marked.toolCallsBeforeFirstMark, null);
  assert.match(marked.stepsUnavailable ?? '', /no call times/);
  const windowed = countToolUsage(
    { tools: [{ name: 'Read' }], tokens: null, compactions: [] },
    marks,
    {
      startedAt: t(0),
      completedAt: t(5),
    },
  );
  assert.deepEqual(windowed.steps, []);
  assert.equal(windowed.toolCallsBeforeFirstMark, null);
  assert.match(windowed.stepsUnavailable ?? '', /no call times/);
});

test('native: tool.started paired by nativeId', async () => {
  const file = await jsonl('native.journal', [
    { event: { type: 'tool.started', at: t(1), nativeId: 'n1', tool: { name: 'Bash' } } },
    { event: { type: 'tool.started', at: t(1), nativeId: 'n1', tool: { name: 'Bash' } } },
    { event: { type: 'tool.completed', at: t(2), nativeId: 'n1', tool: { name: 'Claude tool' } } },
  ]);
  const usage = await measureToolUsage({ runner: 'native', sessionPath: file });
  assert.deepEqual(usage.toolCallsByName, { Bash: 1 });
});

test('antigravity: journal turns split per step at the Gemini reference rate', async () => {
  const tokens = {
    inputTokens: 1_000_000,
    outputTokens: 100_000,
    cachedReadTokens: 2_000_000,
    totalTokens: 3_100_000,
  };
  const file = await jsonl('antigravity.journal', [
    { info: { nativeSessionId: '', model: 'gemini-4-neon-high' } },
    {
      info: { nativeSessionId: 'conversation' },
      event: {
        type: 'session.started',
        sequence: 1,
        at: t(0),
        data: { model: 'gemini-4-neon-high' },
      },
    },
    {
      event: {
        type: 'tool.started',
        sequence: 2,
        at: t(1),
        nativeId: 'n1',
        tool: { name: 'read_file' },
      },
    },
    { event: { type: 'turn.completed', sequence: 3, at: t(5), usage: { tokens } } },
    // A restated event counts once.
    { event: { type: 'turn.completed', sequence: 3, at: t(5), usage: { tokens } } },
    {
      event: {
        type: 'tool.started',
        sequence: 4,
        at: t(12),
        nativeId: 'n2',
        tool: { name: 'run_command' },
      },
    },
    // A turn that reported no usage leaves its step's cost unknown.
    { event: { type: 'turn.completed', sequence: 5, at: t(15) } },
  ]);
  const usage = await measureToolUsage({ runner: 'antigravity', sessionPath: file, marks });
  assert.deepEqual(usage.toolCallsByName, { read_file: 1, run_command: 1 });
  const [first, second] = usage.steps;
  assert.equal(first.totalTokens, 3_100_000);
  // $3 input + $15 output + $0.15 cache read per million tokens.
  assert.ok(Math.abs((first.costUsd ?? 0) - (3 + 1.5 + 0.3)) < 1e-9);
  assert.equal(second.costUsd, null);
});

test('antigravity: each journal read sees its current bytes, even at the same size and mtime', async () => {
  const file = await jsonl('antigravity-fresh.journal', [
    { info: { nativeSessionId: 'conversation', model: 'gemini-4-neon-high' } },
    { event: { type: 'tool.started', sequence: 1, at: t(1), nativeId: 'a', tool: { name: 'x' } } },
  ]);
  const pinned = new Date('2026-01-01T00:00:00Z');
  await utimes(file, pinned, pinned);
  const first = await readNativeJournal(file);
  assert.equal(first.lines, 2);
  assert.deepEqual(
    first.tools.map((tool) => tool.name),
    ['x'],
  );
  await writeFile(file, (await readFile(file, 'utf8')).replace('"name":"x"', '"name":"y"'));
  await utimes(file, pinned, pinned);
  assert.deepEqual(
    (await readNativeJournal(file)).tools.map((tool) => tool.name),
    ['y'],
  );
});

const marks: ChecklistMark[] = [
  { stepNumber: 1, label: '1. Read', checkedAt: t(10) },
  { stepNumber: 2, label: '2. Fix', checkedAt: t(20) },
];

test('counter: segments by issue time, the mark call in its own step', () => {
  const usage = countToolUsage(
    {
      tools: [
        { name: 'bash', issuedAt: t(1) },
        { name: 'bash', issuedAt: t(9) },
        { name: 'edit', issuedAt: t(15) },
        { name: 'bash', issuedAt: t(25) },
      ],
      tokens: [
        { at: t(1), tokens: 100 },
        { at: t(15), tokens: 50 },
      ],
      compactions: [{ at: t(12) }, { at: t(22), tokensBefore: 900 }],
    },
    marks,
  );
  assert.equal(usage.toolCallsBeforeFirstMark, 2);
  assert.equal(usage.compactions, 2);
  assert.deepEqual(
    usage.steps.map((s) => [
      s.segment,
      s.stepNumber,
      s.toolCalls,
      s.totalTokens,
      s.wallMs,
      s.compactions,
    ]),
    [
      ['before-first-mark', 1, 2, 100, 9000, 0],
      ['step', 2, 1, 50, 10000, 1],
      ['after-last-mark', undefined, 1, 0, 5000, 1],
    ],
  );
});

test('counter: a runner that records no compactions reports null with its reason', () => {
  const usage = countToolUsage(
    {
      tools: [{ name: 'bash', issuedAt: t(1) }],
      tokens: [],
      compactions: null,
      compactionsUnavailable: 'Cursor transcripts record no compaction events',
    },
    marks,
  );
  assert.equal(usage.compactions, null);
  assert.equal(usage.compactionsUnavailable, 'Cursor transcripts record no compaction events');
  assert.equal(usage.steps[0].compactions, null);
  const merged = mergeToolUsage([
    usage,
    countToolUsage({ tools: [], tokens: [], compactions: [{ at: t(5) }] }, marks),
  ]);
  assert.equal(merged?.compactions, null, 'one unknown session makes the run total unknown');
});

test('counter: no marks means no segments; tokenless runners report null', () => {
  const none = countToolUsage(
    { tools: [{ name: 'bash', issuedAt: t(1) }], tokens: [], compactions: [] },
    [],
  );
  assert.equal(none.toolCallsBeforeFirstMark, null);
  assert.deepEqual(none.steps, []);
  const tokenless = countToolUsage(
    { tools: [{ name: 'bash', issuedAt: t(1) }], tokens: null, compactions: [] },
    marks,
  );
  assert.equal(tokenless.steps[0].totalTokens, null);
});

test('merge: a session that ends between marks keeps its tail in that step', () => {
  const first = countToolUsage(
    {
      tools: [
        { name: 'a', issuedAt: t(5) },
        { name: 'a', issuedAt: t(11) },
      ],
      tokens: [],
      compactions: [],
    },
    marks,
    { startedAt: t(0), completedAt: t(12) },
  );
  assert.deepEqual(
    first.steps.map((s) => [s.segment, s.stepNumber, s.toolCalls, s.endedAt]),
    [
      ['before-first-mark', 1, 1, t(10)],
      ['step', 2, 1, t(12)],
    ],
  );
  const second = countToolUsage(
    { tools: [{ name: 'b', issuedAt: t(15) }], tokens: [], compactions: [] },
    marks,
    {
      startedAt: t(12),
      completedAt: t(30),
    },
  );
  const merged = mergeToolUsage([first, second]);
  assert.equal(merged?.toolCalls, 3);
  assert.equal(merged?.toolCallsBeforeFirstMark, 1);
  assert.deepEqual(
    merged?.steps.map((s) => [s.segment, s.stepNumber, s.toolCalls, s.startedAt, s.endedAt]),
    [
      ['before-first-mark', 1, 1, t(5), t(10)],
      ['step', 2, 2, t(10), t(20)],
      ['after-last-mark', undefined, 0, t(20), t(30)],
    ],
  );
});

test('codex: an item starts at its recorded start time', async () => {
  const file = await jsonl('codex-start.jsonl', [
    {
      type: 'event_msg',
      timestamp: t(30),
      payload: {
        type: 'item_completed',
        started_at_ms: Date.parse(t(2)),
        item: { type: 'Extension', id: 'x1' },
      },
    },
  ]);
  const usage = await measureToolUsage({
    runner: 'codex',
    sessionPath: file,
    marks: [{ stepNumber: 1, label: '1. Read', checkedAt: t(10) }],
  });
  assert.equal(usage.toolCallsBeforeFirstMark, 1);
});

test('merge: a later session starts mid-run', () => {
  const first = countToolUsage(
    { tools: [{ name: 'a', issuedAt: t(5) }], tokens: [], compactions: [] },
    marks,
    {
      startedAt: t(0),
      completedAt: t(12),
    },
  );
  const second = countToolUsage(
    { tools: [{ name: 'b', issuedAt: t(15) }], tokens: [], compactions: [] },
    marks,
    {
      startedAt: t(12),
      completedAt: t(30),
    },
  );
  const merged = mergeToolUsage([first, second]);
  assert.equal(merged?.toolCalls, 2);
  assert.equal(merged?.toolCallsBeforeFirstMark, 1);
  assert.deepEqual(
    merged?.steps.map((s) => [s.segment, s.stepNumber]),
    [
      ['before-first-mark', 1],
      ['step', 2],
      ['after-last-mark', undefined],
    ],
  );
});

test('live: any chunking of a transcript gives the full read, and closed steps are frozen', async () => {
  const lines = [1, 5, 12, 15, 22, 25].map((second) =>
    JSON.stringify({
      type: 'message',
      id: `m${second}`,
      timestamp: t(second),
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: `c${second}`, name: 'bash' }],
        usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } },
      },
    }),
  );
  lines.splice(3, 0, JSON.stringify({ type: 'compaction', timestamp: t(14), tokensBefore: 900 }));
  const text = `${lines.join('\n')}\n`;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'live-usage-'));
  const file = path.join(dir, 'pi.jsonl');
  await writeFile(file, text);
  const full = await measureToolUsage({ runner: 'pi', sessionPath: file, marks });
  await rm(dir, { recursive: true, force: true });
  for (const size of [1, 7, 64, text.length]) {
    const live = createLiveToolUsage('pi')!;
    let summary;
    for (let at = 0; at < text.length; at += size) {
      live.append(Buffer.from(text.slice(at, at + size)));
      summary = live.summary(marks);
    }
    assert.equal(summary!.toolCalls, full.toolCalls, `chunk ${size}`);
    assert.equal(summary!.compactions, 1);
    assert.equal(summary!.costUsd, 3);
    assert.deepEqual(
      summary!.steps.map((step) => [step.stepNumber ?? 'end', step.toolCalls, step.compactions]),
      full.steps.map((step) => [step.stepNumber ?? 'end', step.toolCalls, step.compactions]),
    );
  }
  assert.equal(createLiveToolUsage('cursor'), undefined, 'cursor has no appendable transcript');
});

const codexLine = (record: Record<string, unknown>) => `${JSON.stringify(record)}\n`;
const codexItem = (completed: number, started: number, id: string) =>
  codexLine({
    timestamp: t(completed),
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      started_at_ms: Date.parse(t(started)),
      item: { type: 'CommandExecution', id },
    },
  });

test('live: codex bills cached input at the cached rate', () => {
  const live = createLiveToolUsage('codex')!;
  const usage = (input: number, cached: number, output: number) =>
    codexLine({
      type: 'event_msg',
      timestamp: t(2),
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: input,
            cached_input_tokens: cached,
            output_tokens: output,
            total_tokens: input + output,
          },
        },
      },
    });
  live.append(
    Buffer.from(
      codexLine({ type: 'turn_context', timestamp: t(1), payload: { model: 'gpt-6.1-sol' } }) +
        usage(1_000_000, 900_000, 10_000) +
        usage(2_000_000, 1_800_000, 20_000),
    ),
  );
  // Each of the two samples: 100k uncached at $2, 900k cached at $0.10, 10k output at $10 per 1M.
  assert.equal(live.summary([])!.costUsd?.toFixed(4), '0.7800');
});

test('OpenAI GPT-5 and GPT-6 rows match the published standard short-context rates', () => {
  assert.deepEqual(OPENAI_PRICING, {
    'gpt-6.2-astra': { input: 8.0, cached_input: 0.4, output: 40.0 },
    'gpt-6.2-sol': { input: 2.0, cached_input: 0.1, output: 10.0 },
    'gpt-6-astra': { input: 10.0, cached_input: 1.0, output: 50.0 },
    'gpt-6.1-sol': { input: 2.0, cached_input: 0.1, output: 10.0 },
    'gpt-6-sol': { input: 2.0, cached_input: 0.2, output: 10.0 },
    'gpt-5.6-sol': { input: 4.0, cached_input: 0.4, output: 20.0 },
    'gpt-5.6-terra': { input: 2.0, cached_input: 0.2, output: 12.0 },
    'gpt-5.6-luna': { input: 0.2, cached_input: 0.02, output: 1.2 },
    'gpt-5.6': { input: 4.0, cached_input: 0.4, output: 20.0 },
    'gpt-5.5': { input: 5.0, cached_input: 0.5, output: 30.0 },
    'gpt-5.4': { input: 2.5, cached_input: 0.25, output: 15.0 },
    'gpt-5.3-codex': { input: 1.75, cached_input: 0.175, output: 14.0 },
  });
});

test('live: a record timed inside a frozen step is added to that step, not lost', () => {
  const live = createLiveToolUsage('codex')!;
  live.append(Buffer.from(codexItem(5, 4, 'a') + codexItem(12, 11, 'b')));
  let summary = live.summary(marks);
  assert.deepEqual(
    summary.steps.map((step) => [step.stepNumber ?? 'end', step.toolCalls]),
    [
      [1, 1],
      [2, 1],
      ['end', 0],
    ],
  );
  // A long command that started before mark 1 (second 10) completes now.
  live.append(Buffer.from(codexItem(14, 9, 'c')));
  summary = live.summary(marks);
  assert.equal(summary.toolCalls, 3);
  assert.equal(summary.steps[0].toolCalls, 2, 'the back-dated call belongs to step 1');
  // Freezing step 2 later keeps the total.
  live.append(Buffer.from(codexItem(25, 24, 'd')));
  assert.equal(live.summary(marks).toolCalls, 4);
});

test('live: a late record in a step the first read saw nothing of gets that step', () => {
  const live = createLiveToolUsage('codex')!;
  // Marks at 10 and 20; nothing yet in step 1, calls at 12 and 25.
  live.append(Buffer.from(codexItem(13, 12, 'a') + codexItem(26, 25, 'b')));
  live.summary(marks);
  // A long command that started at second 9 completes now: it belongs to step 1.
  live.append(Buffer.from(codexItem(27, 9, 'late')));
  const summary = live.summary(marks);
  assert.deepEqual(
    summary.steps.map((step) => [step.stepNumber ?? 'end', step.toolCalls, step.toolCallsByName]),
    [
      [1, 1, { commandExecution: 1 }],
      [2, 1, { commandExecution: 1 }],
      ['end', 1, { commandExecution: 1 }],
    ],
  );
  assert.equal(summary.toolCalls, 3);
});

test('live: a late priced record keeps an unknown step cost unknown', () => {
  const live = createLiveToolUsage('pi')!;
  const msg = (second: number, cost: unknown) =>
    `${JSON.stringify({ type: 'message', id: `p${second}`, timestamp: t(second), message: { role: 'assistant', content: [], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, ...(cost === undefined ? {} : { cost: { total: cost } }) } } })}\n`;
  live.append(Buffer.from(msg(5, undefined) + msg(12, 1)));
  live.summary(marks);
  live.append(Buffer.from(msg(6, 2)));
  const summary = live.summary(marks);
  assert.equal(summary.steps[0].costUsd, null);
  assert.equal(summary.costUsd, null);
});

test('codex: native items stay the calls after old ones are dropped', () => {
  const live = createLiveToolUsage('codex')!;
  live.append(
    Buffer.from(
      codexItem(5, 4, 'a') +
        codexLine({
          timestamp: t(12),
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: { total_token_usage: { total_tokens: 100, input_tokens: 90, output_tokens: 10 } },
          },
        }) +
        codexLine({
          timestamp: t(12),
          type: 'response_item',
          payload: { type: 'function_call', call_id: 'w', name: 'exec' },
        }),
    ),
  );
  // The token record freezes step 1 and drops item `a`; the wrapper must not then count as a call.
  assert.equal(live.summary(marks).toolCalls, 1, 'the exec wrapper is not a second call');
});

test('counter: a compaction outside the call and token span still counts', () => {
  const usage = countToolUsage(
    {
      tools: [{ name: 'bash', issuedAt: t(5) }],
      tokens: [],
      compactions: [{ at: t(1) }, { at: t(30) }],
    },
    [],
  );
  assert.equal(usage.compactions, 2);
});

test('native/acp: raw file-path and shell titles normalize to canonical kinds and _meta tool names', async () => {
  const file = await jsonl('acp-normalized.journal', [
    {
      event: {
        type: 'tool.started',
        sequence: 1,
        at: t(1),
        nativeId: 'c1',
        tool: { name: 'File temp/tasks/run-1/recipe.json', kind: 'file-read' },
        data: {
          sessionUpdate: 'tool_call',
          toolCallId: 'c1',
          title: 'File temp/tasks/run-1/recipe.json',
          kind: 'read',
        },
      },
    },
    {
      event: {
        type: 'tool.started',
        sequence: 2,
        at: t(2),
        nativeId: 'c2',
        tool: {
          name: 'cd "/Users/dev/workspace" && yarn test --watch=false && echo done',
          kind: 'command',
        },
        data: {
          sessionUpdate: 'tool_call',
          toolCallId: 'c2',
          title: 'cd "/Users/dev/workspace" && yarn test --watch=false && echo done',
          kind: 'execute',
        },
      },
    },
    {
      event: {
        type: 'tool.started',
        sequence: 3,
        at: t(3),
        nativeId: 'c3',
        tool: { name: 'Edit src/app.ts', kind: 'file-edit' },
        data: { sessionUpdate: 'tool_call', toolCallId: 'c3', kind: 'edit' },
      },
    },
    {
      event: {
        type: 'tool.started',
        sequence: 4,
        at: t(4),
        nativeId: 'c4',
        tool: { name: 'Search symbol', kind: 'search' },
        data: { sessionUpdate: 'tool_call', toolCallId: 'c4', kind: 'search' },
      },
    },
    {
      event: {
        type: 'tool.started',
        sequence: 5,
        at: t(5),
        nativeId: 'c5',
        tool: { name: 'Fetch https://example.com', kind: 'web' },
        data: { sessionUpdate: 'tool_call', toolCallId: 'c5', kind: 'fetch' },
      },
    },
    {
      event: {
        type: 'tool.started',
        sequence: 6,
        at: t(6),
        nativeId: 'c6',
        tool: { name: 'Think through plan', kind: 'other' },
        data: { sessionUpdate: 'tool_call', toolCallId: 'c6', kind: 'think' },
      },
    },
    {
      event: {
        type: 'tool.started',
        sequence: 7,
        at: t(7),
        nativeId: 'c7',
        tool: { name: 'Read /tmp/foo.ts', kind: 'file-read' },
        data: {
          sessionUpdate: 'tool_call',
          toolCallId: 'c7',
          kind: 'read',
          _meta: { claudeCode: { toolName: 'Read' } },
        },
      },
    },
    {
      event: {
        type: 'tool.started',
        sequence: 8,
        at: t(8),
        nativeId: 'c8',
        tool: { name: 'Run shell', kind: 'command' },
        data: {
          sessionUpdate: 'tool_call',
          toolCallId: 'c8',
          kind: 'execute',
          _meta: { toolName: 'run_shell' },
        },
      },
    },
    {
      // Bare filename title on an ACP event with no kind must still normalize to 'other'.
      event: {
        type: 'tool.started',
        sequence: 9,
        at: t(9),
        nativeId: 'c9',
        tool: { name: 'README.md' },
        data: { sessionUpdate: 'tool_call', toolCallId: 'c9', title: 'README.md' },
      },
    },
    {
      // Invalid/long _meta.toolName falls back to canonical kind instead of leaking.
      event: {
        type: 'tool.started',
        sequence: 10,
        at: t(10),
        nativeId: 'c10',
        tool: { name: 'Delete old.ts', kind: 'file-edit' },
        data: {
          sessionUpdate: 'tool_call',
          toolCallId: 'c10',
          kind: 'delete',
          _meta: { toolName: 'rm -rf /tmp/old.ts' },
        },
      },
    },
  ]);
  const usage = await measureToolUsage({ runner: 'antigravity', sessionPath: file });
  assert.deepEqual(usage.toolCallsByName, {
    'file-read': 1,
    command: 1,
    'file-edit': 2,
    search: 1,
    web: 1,
    think: 1,
    Read: 1,
    run_shell: 1,
    other: 1,
  });
});

test('native/acp: late kind on tool.completed upgrades generic started calls without clobbering canonical names', async () => {
  const file = await jsonl('acp-late-kind.journal', [
    {
      event: {
        type: 'tool.started',
        sequence: 1,
        at: t(1),
        nativeId: 'late-1',
        tool: { name: 'Terminal' },
        data: { sessionUpdate: 'tool_call', toolCallId: 'late-1', title: 'Terminal' },
      },
    },
    {
      event: {
        type: 'tool.completed',
        sequence: 2,
        at: t(2),
        nativeId: 'late-1',
        tool: { name: 'Terminal: npm test', kind: 'command' },
        data: { sessionUpdate: 'tool_call_update', toolCallId: 'late-1', kind: 'execute' },
      },
    },
    {
      event: {
        type: 'tool.started',
        sequence: 3,
        at: t(3),
        nativeId: 'late-2',
        tool: { name: 'Runner tool', kind: 'other' },
        data: { sessionUpdate: 'tool_call', toolCallId: 'late-2' },
      },
    },
    {
      event: {
        type: 'tool.completed',
        sequence: 4,
        at: t(4),
        nativeId: 'late-2',
        tool: { name: 'Inspect files', kind: 'file-read' },
        data: { sessionUpdate: 'tool_call_update', toolCallId: 'late-2', kind: 'read' },
      },
    },
    {
      event: {
        type: 'tool.started',
        sequence: 5,
        at: t(5),
        nativeId: 'claude-1',
        tool: { name: 'Bash', kind: 'command' },
        data: { type: 'tool_use', id: 'claude-1', name: 'Bash' },
      },
    },
    {
      event: {
        type: 'tool.completed',
        sequence: 6,
        at: t(6),
        nativeId: 'claude-1',
        tool: { name: 'Claude tool' },
        data: { type: 'tool_result', tool_use_id: 'claude-1' },
      },
    },
  ]);
  const usage = await measureToolUsage({ runner: 'native', sessionPath: file });
  assert.deepEqual(usage.toolCallsByName, {
    command: 1,
    'file-read': 1,
    Bash: 1,
  });
});

test('native: preserves non-ACP canonical identifiers and normalizes non-identifier titles', async () => {
  const file = await jsonl('native-mixed-names.journal', [
    {
      event: {
        type: 'tool.started',
        at: t(1),
        nativeId: 'a',
        tool: { name: 'Bash', kind: 'command' },
      },
    },
    {
      event: {
        type: 'tool.started',
        at: t(2),
        nativeId: 'b',
        tool: { name: 'Read', kind: 'file-read' },
      },
    },
    {
      event: {
        type: 'tool.started',
        at: t(3),
        nativeId: 'c',
        tool: { name: 'Edit', kind: 'file-edit' },
      },
    },
    {
      event: {
        type: 'tool.started',
        at: t(4),
        nativeId: 'd',
        tool: { name: 'commandExecution', kind: 'command' },
      },
    },
    {
      event: {
        type: 'tool.started',
        at: t(5),
        nativeId: 'e',
        tool: { name: 'fileChange', kind: 'file-edit' },
      },
    },
    {
      event: {
        type: 'tool.started',
        at: t(6),
        nativeId: 'f',
        tool: { name: 'imageView', kind: 'other' },
      },
    },
    {
      event: {
        type: 'tool.started',
        at: t(7),
        nativeId: 'g',
        tool: { name: 'mcp__server__list_items' },
      },
    },
    {
      event: {
        type: 'tool.started',
        at: t(8),
        nativeId: 'h',
        tool: { name: 'cd /repo && git status', kind: 'command' },
      },
    },
    {
      event: {
        type: 'tool.started',
        at: t(9),
        nativeId: 'i',
        tool: { name: 'temp/tasks/123/recipe.json', kind: 'file-read' },
      },
    },
    { event: { type: 'tool.started', at: t(10), nativeId: 'j', tool: { name: 'x'.repeat(80) } } },
    { event: { type: 'tool.started', at: t(11), nativeId: 'k', tool: {} } },
  ]);
  const usage = await measureToolUsage({ runner: 'native', sessionPath: file });
  assert.deepEqual(usage.toolCallsByName, {
    Bash: 1,
    Read: 1,
    Edit: 1,
    commandExecution: 1,
    fileChange: 1,
    imageView: 1,
    mcp__server__list_items: 1,
    command: 1,
    'file-read': 1,
    other: 1,
    unknown: 1,
  });
});

test('antigravity: 18-step ACP run with 360 unique raw command/file titles stays compact and keeps all steps', async () => {
  const stepCount = 18;
  const stepMarks: ChecklistMark[] = Array.from({ length: stepCount }, (_, index) => ({
    stepNumber: index + 1,
    label: `${index + 1}. Checklist step ${index + 1}`,
    checkedAt: new Date(Date.UTC(2026, 10, 15, 13, index + 1, 0)).toISOString(),
  }));
  const kinds = [
    [
      'execute',
      'command',
      (i: number) =>
        `cd "/Users/dev/worktree" && yarn test --filter step-${i} && echo "${'x'.repeat(120)}"`,
    ],
    ['read', 'file-read', (i: number) => `File temp/tasks/run-34fb6b7f/step-${i}/recipe.json`],
    ['edit', 'file-edit', (i: number) => `Edit packages/example/src/module-${i}.ts`],
    ['search', 'search', (i: number) => `Search pattern_${i} in packages/example`],
  ] as const;
  const records: unknown[] = [{ info: { nativeSessionId: 'agy-18', model: 'gemini-4-neon-high' } }];
  let seq = 0;
  for (let step = 0; step < stepCount; step++) {
    for (let j = 0; j < 20; j++) {
      const idx = step * 20 + j;
      const [rawKind, toolKind, makeTitle] = kinds[j % kinds.length]!;
      const at = new Date(Date.UTC(2026, 10, 15, 13, step, j + 1)).toISOString();
      records.push({
        event: {
          type: 'tool.started',
          sequence: ++seq,
          at,
          nativeId: `call-${idx}`,
          tool: { name: makeTitle(idx), kind: toolKind },
          data: {
            sessionUpdate: 'tool_call',
            toolCallId: `call-${idx}`,
            title: makeTitle(idx),
            kind: rawKind,
          },
        },
      });
    }
    records.push({
      event: {
        type: 'turn.completed',
        sequence: ++seq,
        at: new Date(Date.UTC(2026, 10, 15, 13, step, 50)).toISOString(),
        usage: {
          tokens: {
            inputTokens: 1000,
            outputTokens: 100,
            cachedReadTokens: 0,
            totalTokens: 1100,
          },
        },
      },
    });
  }
  const file = await jsonl('antigravity-18-steps.journal', records);
  const usage = await measureToolUsage({
    runner: 'antigravity',
    sessionPath: file,
    marks: stepMarks,
  });
  assert.equal(usage.toolCalls, 360);
  assert.deepEqual(usage.toolCallsByName, {
    command: 90,
    'file-read': 90,
    'file-edit': 90,
    search: 90,
  });
  assert.equal(usage.steps.filter((step) => step.stepNumber !== undefined).length, 18);
  assert.equal(usage.stepsUnavailable, undefined);
  assert.ok(
    Buffer.byteLength(JSON.stringify(usage), 'utf8') < 16 * 1024,
    'normalized 18-step ACP usage stays well below the 64 KB remote receipt limit',
  );
});

test('antigravity: readNativeJournal and antigravityToolUsageStream roll up child deltas, reconcile unfinished transcripts, and reject untrusted paths', async () => {
  const { dirname } = await import('node:path');
  const childIdA = '44444444-5555-4666-8777-888888888888';
  const childIdB = '99999999-aaaa-4bbb-8ccc-dddddddddddd';
  const childIdC = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const childIdUntrusted = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
  const childTranscriptB = await jsonl(`${childIdB}.jsonl`, [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-07T12:00:15.000Z',
      model: 'gemini-4-neon-high',
      input_tokens: 20_000,
      cache_read_tokens: 80_000,
      output_tokens: 2_000,
    },
  ]);
  const childTranscriptC = await jsonl(`${childIdC}.jsonl`, [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-07T12:00:14.000Z',
      model: 'gemini-4-neon-high',
      input_tokens: 10_000,
      output_tokens: 1_000,
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-07T12:00:18.000Z',
      model: 'gemini-4-neon-high',
      input_tokens: 20_000,
      output_tokens: 2_000,
    },
  ]);
  const trustedRoot = dirname(childTranscriptB);

  const journalPath = await jsonl('antigravity-with-subagents.journal', [
    {
      info: { nativeSessionId: 'parent-conv-1', model: 'gemini-4-neon-high' },
      event: {
        type: 'session.started',
        sequence: 1,
        generation: 'g1',
        at: '2026-12-07T12:00:00.000Z',
        data: { model: 'gemini-4-neon-high' },
      },
    },
    {
      event: {
        type: 'turn.completed',
        sequence: 2,
        generation: 'g1',
        at: '2026-12-07T12:00:10.000Z',
        usage: {
          tokens: {
            inputTokens: 10_000,
            outputTokens: 1_000,
            cachedReadTokens: 0,
            totalTokens: 11_000,
          },
        },
      },
    },
    // Child A emits cumulative progress (5.5k) then terminal (16.5k) -> produces 5.5k + 11k deltas!
    {
      event: {
        type: 'subagent.updated',
        sequence: 3,
        generation: 'g1',
        at: '2026-12-07T12:00:11.000Z',
        subagent: {
          id: childIdA,
          childSessionId: childIdA,
          model: 'gemini-4-neon-high',
          usage: {
            inputTokens: 5_000,
            outputTokens: 500,
            tokens: 5_500,
            usageIncludedInParent: false,
          },
        },
      },
    },
    {
      event: {
        type: 'subagent.completed',
        sequence: 4,
        generation: 'g1',
        at: '2026-12-07T12:00:12.000Z',
        subagent: {
          id: childIdA,
          childSessionId: childIdA,
          model: 'gemini-4-neon-high',
          usage: {
            inputTokens: 15_000,
            outputTokens: 1_500,
            tokens: 16_500,
            usageIncludedInParent: false,
          },
        },
      },
    },
    // Child B referenced only by invoke_subagent tool output -> read from verified root!
    {
      event: {
        type: 'tool.completed',
        sequence: 5,
        generation: 'g1',
        at: '2026-12-07T12:00:13.000Z',
        nativeId: 'call_spawn_b',
        tool: {
          name: 'invoke_subagent',
          status: 'completed',
          output: `Created the following subagent:\n${JSON.stringify({
            conversationId: childIdB,
            logAbsoluteUri: `file://${childTranscriptB}`,
          })}`,
        },
      },
    },
    // Child C emitted partial progress (11k) with no terminal event -> reconciles remaining 22k from transcript!
    {
      event: {
        type: 'subagent.updated',
        sequence: 6,
        generation: 'g1',
        at: '2026-12-07T12:00:14.000Z',
        subagent: {
          id: childIdC,
          childSessionId: childIdC,
          transcriptPath: childTranscriptC,
          model: 'gemini-4-neon-high',
          usage: {
            inputTokens: 10_000,
            outputTokens: 1_000,
            tokens: 11_000,
            usageIncludedInParent: false,
          },
        },
      },
    },
    // Non-subagent tool returning JSON with logAbsoluteUri MUST be ignored.
    {
      event: {
        type: 'tool.completed',
        sequence: 7,
        generation: 'g1',
        at: '2026-12-07T12:00:16.000Z',
        nativeId: 'call_read_json',
        tool: {
          name: 'read_file',
          status: 'completed',
          output: JSON.stringify({
            conversationId: childIdUntrusted,
            logAbsoluteUri: `file://${childTranscriptB}`,
          }),
        },
      },
    },
  ]);

  const { readNativeJournal, antigravityToolUsageStream } = await import('./adapters/native.js');
  const journal = await readNativeJournal(journalPath, { allowedTranscriptRoots: [trustedRoot] });
  const deltasA = (journal.subagents ?? []).filter((entry) => entry.id === childIdA);
  const deltasB = (journal.subagents ?? []).filter((entry) => entry.id === childIdB);
  const deltasC = (journal.subagents ?? []).filter((entry) => entry.id === childIdC);
  const deltasUntrusted = (journal.subagents ?? []).filter(
    (entry) => entry.id === childIdUntrusted,
  );
  assert.deepEqual(
    deltasA.map((d) => ({ at: d.at, tokens: d.tokens?.totalTokens })),
    [
      { at: '2026-12-07T12:00:11.000Z', tokens: 5_500 },
      { at: '2026-12-07T12:00:12.000Z', tokens: 11_000 },
    ],
  );
  assert.equal(
    deltasB.reduce((sum, d) => sum + (d.tokens?.totalTokens ?? 0), 0),
    102_000,
  );
  assert.equal(deltasB[0]?.model, 'gemini-4-neon-high');
  assert.deepEqual(
    deltasC.map((d) => d.tokens?.totalTokens),
    [11_000, 22_000],
  );
  assert.equal(deltasUntrusted.length, 0);

  // Without trustedRoot, unverified transcripts on disk are rejected cleanly.
  const restrictedJournal = await readNativeJournal(journalPath, {
    allowedTranscriptRoots: ['/nonexistent-root'],
  });
  assert.equal(
    (restrictedJournal.subagents ?? []).filter((entry) => entry.id === childIdB).length,
    0,
  );

  const stream = antigravityToolUsageStream(journal);
  const totalStreamTokens = (stream.tokens ?? []).reduce((sum, sample) => sum + sample.tokens, 0);
  assert.equal(totalStreamTokens, 11_000 + 16_500 + 102_000 + 33_000);
});
