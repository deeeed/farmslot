import assert from 'node:assert/strict';
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { providerAccountsConfigPath } from './account-profiles.js';
import {
  event,
  JournalClient,
  line,
  readAllPages,
  sessionInfo,
  subagentReader,
  withTempEnv,
} from './subagent-read.test-support.js';

const claudeToolRows = (count: number, padding: string) =>
  Array.from(
    { length: count },
    (_, index) =>
      line({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: `toolu_${index}`,
              name: 'Bash',
              input: { command: `echo ${index}` },
            },
          ],
        },
      }) +
      line({
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: `toolu_${index}`, content: padding }],
        },
      }),
  ).join('');

function claudeSession(id: string, fields = {}) {
  return sessionInfo('claude', '/work/repo', id, fields);
}

function claudeJournal(session: ReturnType<typeof claudeSession>, childId: string) {
  return new JournalClient(session, [
    event(1, {
      type: 'subagent.started',
      subagent: { id: 'toolu_spawn', childSessionId: childId, spawnToolCallId: 'toolu_spawn' },
    }),
  ]);
}

test('the read RPC pages a finished transcript to its end over more reads than one view batch', async () => {
  await withTempEnv(
    (dir) => ({ CLAUDE_CONFIG_DIR: join(dir, 'claude') }),
    async (dir) => {
      const session = claudeSession('long-transcript');
      const childDir = join(
        dir,
        'claude',
        'projects',
        '-work-repo',
        session.nativeSessionId,
        'subagents',
      );
      mkdirSync(childDir, { recursive: true });
      // 600 tool calls of ~1.2 KiB rows: well over 8 pages of 64 KiB.
      writeFileSync(join(childDir, 'agent-long.jsonl'), claudeToolRows(600, 'x'.repeat(1_100)));
      const read = subagentReader(claudeJournal(session, 'long'), session.id);
      const { events, pages } = await readAllPages(read, 'toolu_spawn');
      assert.ok(pages > 8, `expected more than one view batch, read ${pages} pages`);
      assert.equal(events.filter((item) => item.type === 'tool.completed').length, 600);
      assert.deepEqual(
        events.map((item) => item.sequence),
        events.map((_, index) => index + 1),
      );
    },
  );
});

test('a subagent past the first scan window of a long journal is found, not refused', async () => {
  const session = sessionInfo('antigravity', '/work/repo', 'long-journal');
  const child = '55555555-5555-4555-8555-555555555555';
  const journal = Array.from({ length: 6_000 }, (_, index) =>
    event(index + 1, { type: 'text.delta', text: 'parent' }),
  );
  journal.push(
    event(6_001, { type: 'subagent.started', subagent: { id: child, childSessionId: child } }),
    event(6_002, {
      type: 'tool.started',
      nativeId: `${child}:call_1`,
      tool: { name: 'read_file' },
      data: { subagentId: child },
    }),
  );
  const client = new JournalClient(session, journal);
  const read = subagentReader(client, session.id);
  const first = await read({ subagentId: child });
  assert.deepEqual(first.events, []);
  assert.equal(first.hasMore, true);
  const { events } = await readAllPages(read, child);
  assert.deepEqual(
    events.map((item) => item.sequence),
    [6_002],
  );
});

test('a replaced child transcript restarts from its new start', async () => {
  await withTempEnv(
    (dir) => ({ CLAUDE_CONFIG_DIR: join(dir, 'claude') }),
    async (dir) => {
      const session = claudeSession('replaced');
      const childDir = join(
        dir,
        'claude',
        'projects',
        '-work-repo',
        session.nativeSessionId,
        'subagents',
      );
      mkdirSync(childDir, { recursive: true });
      const file = join(childDir, 'agent-swap.jsonl');
      writeFileSync(file, claudeToolRows(2, 'old'));
      const read = subagentReader(claudeJournal(session, 'swap'), session.id);
      const first = await read({ subagentId: 'toolu_spawn' });
      // A new file at least as long as the old one is still a different file.
      writeFileSync(`${file}.next`, claudeToolRows(3, 'new'));
      renameSync(`${file}.next`, file);
      const next = await read({ subagentId: 'toolu_spawn', cursor: first.cursor });
      assert.equal(next.reset, true);
      assert.equal(next.events.filter((item) => item.type === 'tool.completed').length, 3);
      assert.equal(next.events[0]!.sequence, 1);
    },
  );
});

test('a named profile reads its own config directory and nothing outside it', async () => {
  await withTempEnv(
    (dir) => ({ FARMSLOT_HOME: join(dir, 'farm'), CLAUDE_CONFIG_DIR: join(dir, 'ambient') }),
    async (dir) => {
      const accountContextId = '66666666-6666-4666-8666-666666666666';
      const profileDir = join(dir, 'profile-claude');
      const config = providerAccountsConfigPath();
      mkdirSync(join(config, '..'), { recursive: true });
      writeFileSync(
        config,
        JSON.stringify({
          version: 1,
          accounts: {},
          nativeProfiles: {
            work: {
              id: 'work',
              runner: 'claude',
              directory: profileDir,
              accountContextId,
              state: 'active',
            },
          },
        }),
      );
      const session = claudeSession('profiled', { profileId: 'work', accountContextId });
      for (const root of [profileDir, join(dir, 'ambient')]) {
        const childDir = join(root, 'projects', '-work-repo', session.nativeSessionId, 'subagents');
        mkdirSync(childDir, { recursive: true });
        writeFileSync(
          join(childDir, 'agent-p1.jsonl'),
          line({ type: 'user', message: { content: root === profileDir ? 'profile' : 'ambient' } }),
        );
      }
      const profiled = await subagentReader(
        claudeJournal(session, 'p1'),
        session.id,
      )({
        subagentId: 'toolu_spawn',
      });
      assert.equal(profiled.source, 'transcript');
      assert.equal(profiled.events[0]!.text, 'profile');
      // A link out of the profile's subagents directory is refused.
      const linked = claudeSession('profiled-link', { profileId: 'work', accountContextId });
      const linkDir = join(
        profileDir,
        'projects',
        '-work-repo',
        linked.nativeSessionId,
        'subagents',
      );
      mkdirSync(linkDir, { recursive: true });
      symlinkSync(
        join(
          dir,
          'ambient',
          'projects',
          '-work-repo',
          session.nativeSessionId,
          'subagents',
          'agent-p1.jsonl',
        ),
        join(linkDir, 'agent-p1.jsonl'),
      );
      const escaped = await subagentReader(
        claudeJournal(linked, 'p1'),
        linked.id,
      )({
        subagentId: 'toolu_spawn',
      });
      assert.equal(escaped.source, 'parent');
      // A replaced profile no longer names this conversation's directory.
      const replaced = claudeSession('profiled-replaced', {
        profileId: 'work',
        accountContextId: '77777777-7777-4777-8777-777777777777',
        nativeSessionId: session.nativeSessionId,
      });
      const stale = await subagentReader(
        claudeJournal(replaced, 'p1'),
        replaced.id,
      )({
        subagentId: 'toolu_spawn',
      });
      assert.equal(stale.source, 'parent');
    },
  );
});
