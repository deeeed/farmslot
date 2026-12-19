import assert from 'node:assert/strict';
import test from 'node:test';

import { nativeCommandText } from '../../src/client-cache/native-history.js';
import {
  applySavedOutputPage,
  filterSavedOutput,
  isSavedOutputError,
  mergeSavedOutputEvents,
  savedOutputNextAfter,
  savedOutputPreviousAfter,
  savedOutputRawTool,
  savedOutputTimeline,
  savedOutputToolState,
} from '../../src/client-cache/native-saved-output.js';
import type { NativeSessionEvent, NativeSessionReadResult } from '../../src/rpc/native-session.js';

const session: NativeSessionReadResult['session'] = {
  id: 'session',
  executionNodeId: 'local',
  ownerPrincipalId: 'owner-a',
  profileId: 'profile',
  accountContextId: 'account',
  generation: 'generation',
  nativeSessionId: 'native',
  hostPid: 1,
  runner: 'sample',
  cwd: '/workspace',
  executable: '',
  version: 'sample',
  mode: 'default',
  accountMode: 'native',
  state: 'idle',
  capabilities: {
    modes: ['default'],
    streaming: true,
    tools: true,
    approvals: true,
    questions: true,
    interrupt: true,
    resume: true,
  },
};

const base = (sequence: number, type: NativeSessionEvent['type']): NativeSessionEvent => ({
  sessionId: 'session',
  sequence,
  generation: 'generation',
  at: '2026-01-01T00:00:00.000Z',
  type,
  commandId: 'command',
});

const prompt = (sequence: number, text: string): NativeSessionEvent => ({
  ...base(sequence, 'command.accepted'),
  text,
});
const assistant = (sequence: number, text: string): NativeSessionEvent => ({
  ...base(sequence, 'text.delta'),
  text,
});
const thinking = (sequence: number, text: string): NativeSessionEvent => ({
  ...base(sequence, 'thinking.delta'),
  text,
});
const toolStarted = (sequence: number, nativeId: string, command: string): NativeSessionEvent => ({
  ...base(sequence, 'tool.started'),
  nativeId,
  tool: { name: 'Bash', kind: 'command', command, input: { command } },
});
const toolOutput = (sequence: number, nativeId: string, chunk: string): NativeSessionEvent => ({
  ...base(sequence, 'tool.output.delta'),
  nativeId,
  chunk,
});
const toolCompleted = (
  sequence: number,
  nativeId: string,
  output: string,
  status = 'completed',
): NativeSessionEvent => ({
  ...base(sequence, 'tool.completed'),
  nativeId,
  tool: { name: 'Bash', status, output },
});

const page = (
  events: NativeSessionEvent[],
  cursor: number,
  hasMore: boolean,
  overrides: Partial<NativeSessionReadResult> = {},
): NativeSessionReadResult => ({
  session,
  events,
  cursor,
  hasMore,
  commands: [],
  pendingRequests: [],
  ...overrides,
});

test('merges events by sequence in journal order', () => {
  const merged = mergeSavedOutputEvents(
    [assistant(3, 'c'), assistant(1, 'a')],
    [assistant(2, 'b'), assistant(3, 'c2')],
  );
  assert.deepEqual(
    merged.map((event) => [event.sequence, event.text]),
    [
      [1, 'a'],
      [2, 'b'],
      [3, 'c2'],
    ],
  );
});

test('stitches a tool call split across adjacent pages into one card', () => {
  const first = applySavedOutputPage(
    undefined,
    0,
    page([prompt(1, 'run tests'), toolStarted(2, 't1', 'yarn test')], 2, true),
  );
  assert.equal(savedOutputNextAfter(first), 2);
  const merged = applySavedOutputPage(
    first,
    2,
    page([toolOutput(3, 't1', 'ok\n'), toolCompleted(4, 't1', 'all passed')], 4, false),
  );
  assert.equal(merged.startAfter, 0);
  assert.equal(merged.cursor, 4);
  assert.equal(merged.hasMore, false);
  assert.equal(savedOutputNextAfter(merged), undefined);
  const tools = savedOutputTimeline(merged, { includeThinking: false }).filter(
    (entry) => entry.kind === 'tool',
  );
  assert.equal(tools.length, 1);
  assert.equal(tools[0]!.event.type, 'tool.completed');
  assert.equal(tools[0]!.event.tool?.command, 'yarn test');
  assert.equal(tools[0]!.event.tool?.output, 'all passed');
  assert.equal(savedOutputToolState(tools[0]!), 'completed');
});

test('prepending an earlier page keeps the later end and its hasMore', () => {
  const later = applySavedOutputPage(
    undefined,
    200,
    page([toolCompleted(201, 't1', 'done')], 400, true),
  );
  assert.equal(savedOutputPreviousAfter(later), 0);
  const both = applySavedOutputPage(later, 0, page([toolStarted(200, 't1', 'ls')], 200, true));
  assert.equal(both.startAfter, 0);
  assert.equal(both.cursor, 400);
  assert.equal(both.hasMore, true);
  assert.equal(savedOutputPreviousAfter(both), undefined);
  const [tool] = savedOutputTimeline(both, { includeThinking: false });
  assert.equal(tool!.kind, 'tool');
  assert.equal(tool!.event.tool?.command, 'ls');
});

test('a disjoint page or another generation starts a new window', () => {
  const first = applySavedOutputPage(undefined, 0, page([assistant(1, 'a')], 1, true));
  const far = applySavedOutputPage(first, 900, page([assistant(901, 'z')], 901, false));
  assert.deepEqual(
    far.events.map((event) => event.sequence),
    [901],
  );
  const other = applySavedOutputPage(
    first,
    1,
    page([{ ...assistant(2, 'b'), generation: 'next' }], 2, false, {
      session: { ...session, generation: 'next' },
    }),
  );
  assert.deepEqual(
    other.events.map((event) => event.sequence),
    [2],
  );
});

test('previous page stops at the worker scope start', () => {
  const scoped = applySavedOutputPage(
    undefined,
    0,
    page([assistant(151, 'a')], 151, false, {
      scope: { leaseId: 'lease', startAfter: 150, endAt: 300, released: false },
    }),
  );
  assert.equal(scoped.startAfter, 150);
  assert.equal(savedOutputPreviousAfter(scoped), undefined);
});

test('thinking appears only when asked for', () => {
  const window = applySavedOutputPage(
    undefined,
    0,
    page([prompt(1, 'q'), thinking(2, 'hmm'), assistant(3, 'answer')], 3, false),
  );
  const kinds = (includeThinking: boolean) =>
    savedOutputTimeline(window, { includeThinking }).map((entry) => entry.kind);
  assert.deepEqual(kinds(false), ['user', 'assistant']);
  assert.deepEqual(kinds(true), ['user', 'thinking', 'assistant']);
});

test('filters by kind and errors and searches case-insensitively', () => {
  const window = applySavedOutputPage(
    undefined,
    0,
    page(
      [
        prompt(1, 'Fix Build'),
        toolStarted(2, 'ok', 'yarn lint'),
        toolCompleted(3, 'ok', 'clean'),
        toolStarted(4, 'bad', 'yarn test'),
        toolCompleted(5, 'bad', 'Expected 2 got 3', 'failed'),
        { ...base(6, 'error'), text: 'Runner crashed' },
        assistant(7, 'Done'),
      ],
      7,
      false,
    ),
  );
  const entries = savedOutputTimeline(window, { includeThinking: false });
  const texts = (filter: Parameters<typeof filterSavedOutput>[1], query = '') =>
    filterSavedOutput(entries, filter, query).map((entry) => `${entry.kind}:${entry.text}`);
  assert.equal(texts('all').length, entries.length);
  assert.deepEqual(texts('messages'), ['user:Fix Build', 'assistant:Done']);
  assert.equal(texts('tools').length, 2);
  assert.deepEqual(texts('errors'), [
    `tool:${entries.find((entry) => entry.event.tool?.command === 'yarn test')!.text}`,
    'status:Runner crashed',
  ]);
  assert.deepEqual(texts('all', 'fix build'), ['user:Fix Build']);
  // Raw tool output is searchable, not only the card label.
  assert.equal(texts('tools', 'EXPECTED 2').length, 1);
  assert.deepEqual(texts('messages', 'expected'), []);
  assert.equal(entries.filter(isSavedOutputError).length, 2);
});

test('raw tool text keeps strings verbatim and indents structured values', () => {
  assert.deepEqual(savedOutputRawTool({ name: 'Read', input: { path: 'a' }, output: 'text' }), {
    input: '{\n  "path": "a"\n}',
    output: 'text',
  });
  assert.deepEqual(savedOutputRawTool(undefined), {});
});

test('a started tool without completion is unfinished, not an error', () => {
  const window = applySavedOutputPage(
    undefined,
    0,
    page([toolStarted(1, 't', 'sleep 9')], 1, true),
  );
  const [entry] = savedOutputTimeline(window, { includeThinking: false });
  assert.equal(savedOutputToolState(entry!), 'unfinished');
  assert.equal(isSavedOutputError(entry!), false);
});

test('command cards read output wrapped in a content block list', () => {
  assert.equal(
    nativeCommandText({
      name: 'bash',
      kind: 'command',
      command: 'cat notes.txt',
      output: { content: [{ type: 'text', text: 'alpha\nbeta\n' }] },
    }),
    '$ cat notes.txt\nalpha\nbeta',
  );
});
