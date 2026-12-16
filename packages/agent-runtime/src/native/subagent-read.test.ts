import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  Methods,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type NativeSessionSubagentReadResult,
} from '@farmslot/protocol';
import { nativeTimeline } from '@farmslot/protocol/client-cache';

import { NativeSessionClient } from './client.js';
import { routeNativeSession } from './service.js';

/** A host whose only answer is this session's journal, paged as `read` pages it. */
class JournalClient extends NativeSessionClient {
  constructor(
    private readonly session: NativeSessionInfo,
    private readonly events: NativeSessionEvent[],
  ) {
    super(session.cwd, 'local');
  }
  override read(_owner: string, _id: string, after = 0, limit = 100) {
    const events = this.events.filter((event) => event.sequence > after).slice(0, limit);
    return Promise.resolve<NativeSessionReadResult>({
      session: this.session,
      events,
      cursor: events.at(-1)?.sequence ?? after,
      hasMore: this.events.some((event) => event.sequence > (events.at(-1)?.sequence ?? after)),
      commands: [],
      pendingRequests: [],
    });
  }
}

function sessionInfo(runner: string, cwd: string, id: string): NativeSessionInfo {
  return {
    id,
    generation: 'g',
    hostPid: 0,
    runner,
    nativeSessionId: `native-${id}`,
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    accountContextId: 'owner',
    cwd,
    executable: runner,
    version: 'fixture',
    mode: 'default',
    accountMode: 'native',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: false,
      interrupt: true,
      resume: true,
    },
    state: 'running',
  };
}

const event = (
  sequence: number,
  fields: Partial<NativeSessionEvent> & Pick<NativeSessionEvent, 'type'>,
): NativeSessionEvent => ({ sessionId: 's', generation: 'g', sequence, at: '', ...fields });

const line = (value: unknown) => `${JSON.stringify(value)}\n`;

test('a Claude child transcript is projected page by page from its verified file', async () => {
  const home = mkdtempSync(join(tmpdir(), 'subagent-read-'));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(home, 'claude');
  try {
    const cwd = '/work/repo';
    const session = sessionInfo('claude', cwd, 'claude-session');
    const dir = join(
      home,
      'claude',
      'projects',
      '-work-repo',
      session.nativeSessionId,
      'subagents',
    );
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'agent-a1b2.jsonl');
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
        // The runner is still writing this row.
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
    const read = (params: Record<string, unknown>) =>
      routeNativeSession(client, 'owner', Methods.NATIVE_SESSION_SUBAGENT_READ, {
        sessionId: session.id,
        ...params,
      }) as Promise<NativeSessionSubagentReadResult>;
    const first = await read({ subagentId: 'toolu_spawn' });
    assert.equal(first.source, 'transcript');
    assert.deepEqual(
      first.events.map((item) => item.type),
      ['command.submitted', 'text.delta', 'tool.started'],
    );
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
    const caughtUp = await read({ subagentId: 'a1b2', cursor: second.cursor });
    assert.deepEqual(caughtUp.events, []);
    // Session analytics scope a subagent id by generation.
    const scoped = await read({ subagentId: 'g:toolu_spawn', cursor: second.cursor });
    assert.equal(scoped.source, 'transcript');
    await assert.rejects(read({ subagentId: 'unknown' }), /no such subagent/);
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('a transcript outside its root is never read; parent events are served instead', async () => {
  const home = mkdtempSync(join(tmpdir(), 'subagent-read-'));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(home, 'claude');
  try {
    const session = sessionInfo('claude', '/work/repo', 'escape-session');
    const dir = join(
      home,
      'claude',
      'projects',
      '-work-repo',
      session.nativeSessionId,
      'subagents',
    );
    mkdirSync(dir, { recursive: true });
    const outside = join(home, 'secret.jsonl');
    writeFileSync(outside, line({ type: 'user', message: { content: 'secret' } }));
    symlinkSync(outside, join(dir, 'agent-linked.jsonl'));
    // Named for its child, so only the transcript root keeps it out.
    mkdirSync(join(home, 'agy'));
    const agyOutside = join(home, 'agy', 'transcript.jsonl');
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
    const read = (subagentId: string) =>
      routeNativeSession(client, 'owner', Methods.NATIVE_SESSION_SUBAGENT_READ, {
        sessionId: session.id,
        subagentId,
      }) as Promise<NativeSessionSubagentReadResult>;
    const linked = await read('toolu_x');
    assert.equal(linked.source, 'parent');
    assert.deepEqual(
      linked.events.map((item) => item.sequence),
      [1, 3],
    );
    const agy = await read('agy');
    assert.equal(agy.source, 'parent');
    assert.ok(agy.events.every((item) => item.type === 'subagent.started'));
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('inline subagent events are scoped from the parent journal with a resumable cursor', async () => {
  const session = sessionInfo('codex', '/work/repo', 'codex-session');
  const child = '11111111-1111-4111-8111-111111111111';
  const events = [
    event(1, { type: 'subagent.started', subagent: { id: child, childSessionId: child } }),
    event(2, { type: 'text.delta', text: 'parent', data: { subagentId: null } }),
    event(3, {
      type: 'tool.started',
      nativeId: 'call_1',
      tool: { name: 'shell' },
      data: { subagentId: child },
    }),
  ];
  const client = new JournalClient(session, events);
  const read = (cursor?: string) =>
    routeNativeSession(client, 'owner', Methods.NATIVE_SESSION_SUBAGENT_READ, {
      sessionId: session.id,
      subagentId: child,
      ...(cursor ? { cursor } : {}),
    }) as Promise<NativeSessionSubagentReadResult>;
  const first = await read();
  assert.deepEqual(
    first.events.map((item) => item.sequence),
    [1, 3],
  );
  events.push(
    event(4, {
      type: 'tool.completed',
      nativeId: 'call_1',
      tool: { name: 'shell' },
      data: { subagentId: child },
    }),
  );
  const next = await read(first.cursor);
  assert.deepEqual(
    next.events.map((item) => item.sequence),
    [4],
  );
});
