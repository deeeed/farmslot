import assert from 'node:assert/strict';
import test from 'node:test';

import { buildTranscriptDigest, clipBlock } from './transcript-digest.js';

const at = (second: number) => new Date(Date.UTC(2026, 11, 22, 6, 0, second)).toISOString();
const jsonl = (records: unknown[]) => records.map((record) => JSON.stringify(record)).join('\n');
const claudeCall = (id: string, command: string, second = 0) => ({
  type: 'assistant',
  timestamp: at(second),
  message: {
    role: 'assistant',
    content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }],
  },
});
const claudeResult = (id: string, content: string, failed = false, second = 0) => ({
  type: 'user',
  timestamp: at(second),
  message: {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: id, content, is_error: failed }],
  },
});

test('a clipped command keeps its tail and quotes failures from the omitted middle', () => {
  const output = `start\n${'x'.repeat(3000)}\nEPERM: operation not permitted\n${'y'.repeat(3000)}\nexit status 7`;
  const { text, clipped } = clipBlock(output, 300);
  assert.equal(clipped, true);
  assert.match(text, /^start/u);
  assert.match(text, /\[truncated \d+ chars\]/u);
  assert.match(text, /EPERM: operation not permitted/u);
  assert.ok(text.endsWith('exit status 7'));
  assert.deepEqual(clipBlock('short', 300), { text: 'short', clipped: false });
});

test('failure lines that do not fit are counted', () => {
  const output = `${'x'.repeat(400)}\n${Array.from({ length: 40 }, (_, i) => `error ${i}`).join('\n')}\n${'y'.repeat(400)}`;
  assert.match(clipBlock(output, 100).text, /\[15 more failure lines omitted\]/u);
});

test('Claude, Pi and Codex transcripts yield the call, its failure and the time between them', () => {
  const claude = buildTranscriptDigest([
    jsonl([claudeCall('a', 'yarn test', 1), claudeResult('a', 'boom', true, 4)]),
  ]);
  assert.match(claude.text, /\[T1 CALL Bash L1\]\n\{"command":"yarn test"\}/u);
  assert.match(claude.text, /\[RESULT Bash FAILED L2, \+3\.0s\]\nboom/u);
  const pi = buildTranscriptDigest([
    jsonl([
      {
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'toolCall', id: 'b', name: 'bash', arguments: { command: 'yarn test' } },
          ],
        },
      },
      {
        type: 'message',
        message: {
          role: 'toolResult',
          toolCallId: 'b',
          isError: true,
          content: [{ type: 'text', text: 'boom' }],
        },
      },
    ]),
  ]);
  assert.match(pi.text, /\[RESULT bash FAILED L2\]\nboom/u);
  const codex = buildTranscriptDigest([
    jsonl([
      {
        type: 'response_item',
        payload: { type: 'function_call', name: 'exec', call_id: 'c', arguments: 'yarn test' },
      },
      {
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: 'c', output: 'boom' },
      },
    ]),
  ]);
  assert.match(codex.text, /\[T1 CALL exec L1\]\nyarn test\n\n\[RESULT exec L2\]\nboom/u);
});

test('a Pi session keeps its failed calls, their retry and the time each took', () => {
  const row = (second: number, message: object) => ({
    type: 'message',
    id: `row-${second}`,
    timestamp: at(second),
    message,
  });
  const call = (id: string, name: string, args: object) => ({
    role: 'assistant',
    content: [{ type: 'toolCall', id, name, arguments: args }],
  });
  const result = (toolCallId: string, toolName: string, text: string, isError: boolean) => ({
    role: 'toolResult',
    toolCallId,
    toolName,
    content: [{ type: 'text', text }],
    isError,
  });
  const { text, unreadableLines } = buildTranscriptDigest([
    jsonl([
      { type: 'session', version: 3, id: 'session-1', timestamp: at(0), cwd: '/work' },
      { type: 'model_change', id: 'm', provider: 'localsparks', modelId: 'deepseek' },
      row(1, call('a', 'bash', { command: 'yarn test' })),
      row(13, result('a', 'bash', 'Exit code 1: EPERM', true)),
      row(14, call('b', 'bash', { command: 'yarn test' })),
      row(20, result('b', 'bash', 'ok', false)),
      row(21, result('gone', 'read', 'ENOENT', true)),
    ]),
  ]);
  assert.equal(unreadableLines, 0);
  assert.match(text, /\[T1 CALL bash L3\]\n\{"command":"yarn test"\}/u);
  assert.match(text, /\[RESULT bash FAILED L4, \+12\.0s\]\nExit code 1: EPERM/u);
  assert.match(text, /\[T2 CALL bash L5, \+1\.0s\]/u, 'the retry is its own turn');
  assert.match(text, /\[RESULT bash L6, \+6\.0s\]\nok/u);
  assert.match(text, /\[RESULT read FAILED L7/u, 'a result without its call still names its tool');
});

test('a digest over the cap marks the omission, keeps failed results and reports its full size', () => {
  const records = Array.from({ length: 200 }, (_, i) => [
    claudeCall(`t${i}`, `step ${i} ${'c'.repeat(200)}`),
    claudeResult(`t${i}`, i === 100 ? 'the middle failure' : `ok ${i}`, i === 100),
  ]).flat();
  const transcript = jsonl(records);
  const whole = buildTranscriptDigest([transcript]);
  assert.equal(whole.truncated, false);
  assert.doesNotMatch(whole.text, /DIGEST TRUNCATED/u);
  const capped = buildTranscriptDigest([transcript], 10_000);
  assert.equal(capped.truncated, true);
  assert.equal(capped.sourceBytes, Buffer.byteLength(whole.text));
  assert.ok(Buffer.byteLength(capped.text) <= 10_000);
  assert.match(capped.text, /\[DIGEST TRUNCATED: \d+ of 400 blocks omitted/u);
  assert.match(capped.text, /the middle failure/u);
  assert.match(capped.text, /step 0 /u);
  assert.match(capped.text, /ok 199/u);
});

test('failures that do not fit together are each cut to a share of the room left', () => {
  const failure = (index: number) => `failure ${index} ${'e'.repeat(3_900)}`;
  const records = Array.from({ length: 60 }, (_, i) => [
    claudeCall(`t${i}`, `step ${i} ${'c'.repeat(900)}`),
    claudeResult(`t${i}`, i >= 25 && i < 35 ? failure(i) : 'ok', i >= 25 && i < 35),
  ]).flat();
  const { text } = buildTranscriptDigest([jsonl(records)], 32_000);
  assert.ok(Buffer.byteLength(text) <= 32_000, String(Buffer.byteLength(text)));
  assert.match(text, /\[cut to fit\]/u);
  const kept = text.match(/\nfailure \d+ /gu)?.length ?? 0;
  assert.ok(kept >= 5, `${kept} of 10 failures kept`);
  assert.match(text, new RegExp(`${kept} of their 10 failed results follow`, 'u'));
});

test('damaged lines are counted and a resumed session does not repeat records', () => {
  const record = { ...claudeCall('a', 'once'), uuid: 'same' };
  const digest = buildTranscriptDigest([`${JSON.stringify(record)}\n{"type":`, jsonl([record])]);
  assert.equal(digest.unreadableLines, 1);
  assert.equal(digest.text.match(/once/gu)?.length, 1);
});

test('a context snapshot does not replay the calls, results and prose it repeats', () => {
  const said = { type: 'assistant', message: { role: 'assistant', content: 'Reading the task.' } };
  const turn = [
    { ...said, uuid: 'said' },
    { ...claudeCall('a', 'once'), uuid: 'call' },
    { ...claudeResult('a', 'done'), uuid: 'result' },
  ];
  const once = buildTranscriptDigest([jsonl(turn)]).text;
  const snapshots = turn.map(({ uuid: _uuid, ...record }) => record);
  assert.equal(buildTranscriptDigest([jsonl([...turn, ...snapshots])]).text, once);
  const again = buildTranscriptDigest([jsonl([...turn, { ...said, uuid: 'said-again' }])]).text;
  assert.equal(again.match(/Reading the task\./gu)?.length, 2, 'a real repeat is kept');
});
