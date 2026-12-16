import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { nativeTimeline } from '@farmslot/protocol/client-cache';

import {
  event,
  JournalClient,
  line,
  sessionInfo,
  subagentReader,
  withTempEnv,
} from './subagent-read.test-support.js';

function claudeChildDir(root: string, nativeSessionId: string): string {
  const dir = join(root, 'projects', '-work-repo', nativeSessionId, 'subagents');
  mkdirSync(dir, { recursive: true });
  return dir;
}

test('a Claude child transcript is read row by row and waits on a row still being written', async () => {
  await withTempEnv(
    (dir) => ({ CLAUDE_CONFIG_DIR: join(dir, 'claude') }),
    async (dir) => {
      const session = sessionInfo('claude', '/work/repo', 'claude-session');
      const file = join(
        claudeChildDir(join(dir, 'claude'), session.nativeSessionId),
        'agent-a1b2.jsonl',
      );
      writeFileSync(
        file,
        line({ type: 'user', message: { role: 'user', content: 'Find the bug' } }) +
          line({
            type: 'assistant',
            message: {
              content: [
                { type: 'text', text: 'Reading.' },
                { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'a.ts' } },
              ],
            },
          }) +
          '{"type":"user","message":',
      );
      const client = new JournalClient(session, [
        event(1, {
          type: 'subagent.started',
          subagent: { id: 'toolu_spawn', spawnToolCallId: 'toolu_spawn', async: true },
        }),
        event(2, {
          type: 'subagent.updated',
          subagent: { id: 'toolu_spawn', childSessionId: 'a1b2' },
        }),
      ]);
      const read = subagentReader(client, session.id);
      const first = await read({ subagentId: 'toolu_spawn' });
      assert.equal(first.source, 'transcript');
      assert.deepEqual(
        first.events.map((item) => item.type),
        ['command.submitted', 'text.delta', 'tool.started'],
      );
      // Only a partial row remains, so another read now would not advance.
      assert.equal(first.hasMore, false);
      const blocked = await read({ subagentId: 'toolu_spawn', cursor: first.cursor });
      assert.deepEqual(blocked, { ...first, events: [] });
      appendFileSync(
        file,
        `${JSON.stringify({ content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] })}}\n`,
      );
      const second = await read({ subagentId: 'a1b2', cursor: first.cursor });
      assert.deepEqual(
        second.events.map((item) => [item.type, item.nativeId]),
        [['tool.completed', 'toolu_1']],
      );
      const entries = nativeTimeline([...first.events, ...second.events]);
      assert.deepEqual(
        entries.map((entry) => entry.kind),
        ['user', 'assistant', 'tool'],
      );
      assert.equal(entries[2]!.event.tool?.output, 'ok');
      assert.deepEqual((await read({ subagentId: 'a1b2', cursor: second.cursor })).events, []);
      // Session analytics scope a subagent id by generation.
      const scoped = await read({ subagentId: 'g:toolu_spawn', cursor: second.cursor });
      assert.equal(scoped.source, 'transcript');
      await assert.rejects(read({ subagentId: 'unknown' }), /no such subagent/);
    },
  );
});

test('a transcript outside its root is never read; parent events are served instead', async () => {
  await withTempEnv(
    (dir) => ({ CLAUDE_CONFIG_DIR: join(dir, 'claude') }),
    async (dir) => {
      const session = sessionInfo('claude', '/work/repo', 'escape-session');
      const childDir = claudeChildDir(join(dir, 'claude'), session.nativeSessionId);
      const outside = join(dir, 'secret.jsonl');
      writeFileSync(outside, line({ type: 'user', message: { content: 'secret' } }));
      symlinkSync(outside, join(childDir, 'agent-linked.jsonl'));
      // Named for its child, so only the transcript root keeps it out.
      mkdirSync(join(dir, 'agy'));
      const agyOutside = join(dir, 'agy', 'transcript.jsonl');
      writeFileSync(agyOutside, line({ type: 'USER_INPUT', content: 'secret' }));
      const client = new JournalClient(session, [
        event(1, { type: 'tool.started', nativeId: 'toolu_x', tool: { name: 'Task' } }),
        event(2, { type: 'text.delta', text: 'parent text' }),
        event(3, {
          type: 'tool.completed',
          nativeId: 'toolu_x',
          tool: { name: 'Task', output: 'done' },
          data: { childSessionId: 'linked' },
        }),
        // A journal-recorded path outside the runner's root never widens what is opened.
        event(4, {
          type: 'subagent.started',
          subagent: { id: 'agy', childSessionId: 'agy', transcriptPath: agyOutside },
        }),
      ]);
      const read = subagentReader(client, session.id);
      const linked = await read({ subagentId: 'toolu_x' });
      assert.equal(linked.source, 'parent');
      assert.deepEqual(
        linked.events.map((item) => item.sequence),
        [1, 3],
      );
      const agy = await read({ subagentId: 'agy' });
      assert.equal(agy.source, 'parent');
      assert.ok(!JSON.stringify(agy.events).includes('secret'));
    },
  );
});

test('an ACP subagent that reported its conversation is read from its own transcript', async () => {
  await withTempEnv(
    (dir) => ({ HOME: dir }),
    async (dir) => {
      const child = '22222222-2222-4222-8222-222222222222';
      const logs = join(dir, '.gemini', 'antigravity-cli', 'brain', child, '.system_generated');
      mkdirSync(join(logs, 'logs'), { recursive: true });
      const transcriptPath = join(logs, 'logs', 'transcript.jsonl');
      writeFileSync(
        transcriptPath,
        line({
          step_index: 0,
          type: 'USER_INPUT',
          status: 'DONE',
          content: '<USER_REQUEST>\nList files\n</USER_REQUEST>',
        }) +
          line({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            tool_calls: [{ name: 'run_command', args: { CommandLine: '"ls"' } }],
          }) +
          line({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'a.txt' }) +
          line({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Found a.txt' }),
      );
      const session = sessionInfo('antigravity', '/work/repo', 'agy-session');
      const client = new JournalClient(session, [
        event(1, {
          type: 'tool.started',
          nativeId: 'call_spawn_1',
          tool: { name: 'invoke_subagent' },
        }),
        event(2, {
          type: 'subagent.started',
          subagent: {
            id: child,
            childSessionId: child,
            spawnToolCallId: 'call_spawn_1',
            transcriptPath,
          },
        }),
      ]);
      const page = await subagentReader(client, session.id)({ subagentId: `g:${child}` });
      assert.equal(page.source, 'transcript');
      const entries = nativeTimeline(page.events);
      assert.deepEqual(
        entries.map((entry) => entry.kind),
        ['user', 'tool', 'assistant'],
      );
      assert.equal(entries[0]!.text, 'List files');
      assert.equal(entries[1]!.event.tool?.command, 'ls');
      assert.equal(entries[1]!.event.tool?.output, 'a.txt');
      assert.equal(entries[2]!.text, 'Found a.txt');
    },
  );
});

test('an ACP spawn that omits its child conversation shows its parent-side launch only', async () => {
  // Antigravity 1.5.32 completes invoke_subagent without rawOutput, so no subagent.started exists.
  const session = sessionInfo('antigravity', '/work/repo', 'agy-1532-session');
  const child = '33333333-3333-4333-8333-333333333333';
  const client = new JournalClient(session, [
    event(1, {
      type: 'tool.started',
      nativeId: 'call_spawn_1',
      tool: { name: 'invoke_subagent', input: { Prompt: 'Inspect docs' } },
    }),
    event(2, {
      type: 'tool.completed',
      nativeId: 'call_spawn_1',
      tool: { name: 'invoke_subagent' },
    }),
    event(3, {
      type: 'tool.started',
      nativeId: `${child}:call_read_1`,
      tool: { name: 'read_file' },
      data: { subagentId: child },
    }),
  ]);
  const read = subagentReader(client, session.id);
  // Session analytics list the spawn as `<generation>:<toolCallId>`.
  const page = await read({ subagentId: 'g:call_spawn_1' });
  assert.equal(page.source, 'parent');
  assert.deepEqual(
    page.events.map((item) => item.sequence),
    [1, 2],
  );
  // The unbound child is never guessed onto the spawn.
  await assert.rejects(read({ subagentId: child }), /no such subagent/);
});

test('ACP child tool events tagged in the parent journal page by a resumable cursor', async () => {
  // The ACP adapter tags each child tool event with `data.subagentId` (acp-requests.ts).
  const session = sessionInfo('antigravity', '/work/repo', 'acp-inline-session');
  const child = '11111111-1111-4111-8111-111111111111';
  const client = new JournalClient(session, [
    event(1, { type: 'subagent.started', subagent: { id: child, childSessionId: child } }),
    event(2, { type: 'text.delta', text: 'parent', data: { subagentId: null } }),
    event(3, {
      type: 'tool.started',
      nativeId: `${child}:call_1`,
      tool: { name: 'read_file' },
      data: { subagentId: child },
    }),
  ]);
  const read = subagentReader(client, session.id);
  const first = await read({ subagentId: child });
  assert.deepEqual(
    first.events.map((item) => item.sequence),
    [3],
  );
  client.events.push(
    event(4, {
      type: 'tool.completed',
      nativeId: `${child}:call_1`,
      tool: { name: 'read_file' },
      data: { subagentId: child },
    }),
  );
  const next = await read({ subagentId: child, cursor: first.cursor });
  assert.deepEqual(
    next.events.map((item) => item.sequence),
    [4],
  );
});

test('a Codex subagent reads as the lifecycle its runner records', async () => {
  // codex-subagents.ts emits only `subagent.*` for a child thread; no child tool or text events.
  const session = sessionInfo('codex', '/work/repo', 'codex-session');
  const thread = '44444444-4444-4444-8444-444444444444';
  const lifecycle = { id: thread, childSessionId: thread, async: true };
  const client = new JournalClient(session, [
    event(1, {
      type: 'subagent.started',
      subagent: {
        ...lifecycle,
        spawnToolCallId: 'item_1',
        label: 'Reviewer',
        description: 'Review the diff',
        currentActivity: 'Generating',
      },
    }),
    event(2, {
      type: 'subagent.updated',
      subagent: { ...lifecycle, currentActivity: 'Running command', updateOnly: true },
    }),
    event(3, { type: 'subagent.completed', subagent: { ...lifecycle, updateOnly: true } }),
  ]);
  const page = await subagentReader(client, session.id)({ subagentId: `g:${thread}` });
  assert.equal(page.source, 'parent');
  assert.deepEqual(
    nativeTimeline(page.events).map((entry) => [entry.kind, entry.text]),
    [
      ['user', 'Review the diff'],
      ['status', 'Subagent completed'],
    ],
  );
});
