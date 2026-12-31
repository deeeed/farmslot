import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import type { NativeSessionAdvertisedCommand, NativeSessionInfo } from '@farmslot/protocol';

import { readLastJournalInfoEntrySync } from '../journal-tail.js';
import { appendDurable } from '../storage.js';
import { NativeWorkerHistory } from '../worker-history.js';

import { closeSession } from './close.js';
import { compactEventDiagnostics } from './diagnostics.js';
import { HostStoppedSessions } from './host-stop.js';
import { loadPersistedSessions, persistRecord } from './journal.js';
import { hydrateRecord, replayJournal } from './journal-replay.js';
import { makeInfo, makeState, OWNER } from './session-state.test-support.js';
import { recordProcessSnapshot } from './startup-launch.js';
import { type JournalEntry, NativeCommandReceipts, type SessionRecord } from './types.js';

function makeRecord(info: NativeSessionInfo): SessionRecord {
  return {
    workerHistory: new NativeWorkerHistory(),
    conversations: new Map(),
    info,
    events: [],
    commands: new NativeCommandReceipts(),
    pendingRequests: new Map(),
    context: {},
    sending: false,
  };
}

function journalEntries(state: ReturnType<typeof makeState>, id: string): JournalEntry[] {
  return readFileSync(join(state.root, `${id}.journal`), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as JournalEntry);
}

const catalog: NativeSessionAdvertisedCommand[] = Array.from({ length: 50 }, (_, index) => ({
  name: `skill-${index}`,
  description: 'd'.repeat(200),
  source: 'runner',
}));

test('info snapshots journal the command catalog only when it changes', () => {
  const state = makeState();
  try {
    const record = makeRecord(makeInfo('catalog', { availableCommands: catalog }));
    state.sessions.set(record.info.id, record);
    persistRecord(state, record);
    for (const next of ['running', 'idle', 'running', 'idle'] as const) {
      record.info.state = next;
      persistRecord(state, record);
    }
    const withCatalog = () =>
      journalEntries(state, 'catalog').filter((entry) => entry.info?.availableCommands);
    assert.equal(withCatalog().length, 1, 'the catalog is written once');
    let replayed = replayJournal(state, join(state.root, 'catalog.journal'))!;
    assert.deepEqual(replayed.info, record.info);

    // The last snapshot leaves the catalog out. Cleanup reads only that tail entry, and the stop
    // record it appends keeps the marker, so replay still finds the catalog.
    const journal = join(state.root, 'catalog.journal');
    const latest = readLastJournalInfoEntrySync(journal)!;
    assert.equal(latest.sameAvailableCommands, true);
    assert.equal(latest.info.availableCommands, undefined);
    appendDurable(journal, {
      info: { ...latest.info, processStopped: true },
      sameAvailableCommands: latest.sameAvailableCommands,
    });
    record.info.processStopped = true;
    replayed = replayJournal(state, journal)!;
    assert.deepEqual(replayed.info, record.info);
    state.persisted.set(record, state.persisted.get(replayed)!);

    delete record.info.availableCommands;
    persistRecord(state, record);
    replayed = replayJournal(state, join(state.root, 'catalog.journal'))!;
    assert.equal(replayed.info.availableCommands, undefined);
    assert.deepEqual(replayed.info, record.info);
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});

test('an older journal whose snapshot dropped the catalog replays without it', () => {
  const state = makeState();
  try {
    // Older hosts wrote every info whole: a later one without a catalog had none.
    const info = makeInfo('legacy', { availableCommands: catalog });
    const { availableCommands: _dropped, ...cleared } = info;
    const lines = [{ info, context: {} }, { info: { ...cleared, state: 'running' as const } }];
    writeFileSync(
      join(state.root, 'legacy.journal'),
      lines.map((line) => `${JSON.stringify(line)}\n`).join(''),
    );
    const replayed = replayJournal(state, join(state.root, 'legacy.journal'))!;
    assert.equal(replayed.info.availableCommands, undefined);
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});

test('process snapshots drop exited children and keep the leader', () => {
  const state = makeState();
  try {
    const record = makeRecord(makeInfo('tree', { state: 'running', processPid: 100 }));
    state.sessions.set(record.info.id, record);
    persistRecord(state, record);
    const proc = (pid: number) => ({ pid, parent: 100, group: 100, identity: `start-${pid}` });
    recordProcessSnapshot(state, record, [proc(100), proc(101), proc(102)]);
    recordProcessSnapshot(state, record, [proc(100), proc(101), proc(102), proc(103)]);
    recordProcessSnapshot(state, record, [proc(100), proc(104)]);
    assert.deepEqual(
      record.processes!.map((process) => process.pid),
      [100, 104],
    );
    recordProcessSnapshot(state, record, [proc(104)]);
    assert.deepEqual(
      record.processes!.map((process) => process.pid),
      [100, 104],
    );
    const entries = journalEntries(state, 'tree');
    assert.deepEqual(
      entries.filter((entry) => entry.processesAdded).map((entry) => entry.processesAdded!.length),
      [3, 1],
    );
    const replayed = replayJournal(state, join(state.root, 'tree.journal'))!;
    assert.deepEqual(replayed.processes, record.processes);
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});

test('tool events are retained at a bounded size while message text is not cut', () => {
  const output = 'o'.repeat(200 * 1024);
  const compacted = compactEventDiagnostics({
    type: 'tool.completed',
    nativeId: 'tool-1',
    tool: { name: 'shell', input: { command: 'i'.repeat(40 * 1024) }, output },
  });
  assert.ok(Buffer.byteLength(JSON.stringify(compacted)) <= 32 * 1024);
  assert.match(
    String(compacted.tool!.output),
    /^o+\n\[native tool payload truncated: \d+ bytes\]$/,
  );
  assert.match(String(compacted.tool!.input), /native event payload omitted/);
  // Escaped terminal output still fits its cap once encoded.
  const colored = compactEventDiagnostics({
    type: 'tool.completed',
    tool: { name: 'shell', output: '\u001b[31mred\u001b[0m\n'.repeat(8_000) },
  });
  assert.ok(Buffer.byteLength(JSON.stringify(colored.tool!.output)) <= 12 * 1024);
  assert.match(String(colored.tool!.output), /native tool payload truncated/);
  const small = { type: 'tool.completed' as const, tool: { name: 'shell', output: 'ok' } };
  assert.equal(compactEventDiagnostics(small), small);
  const text = { type: 'text.delta' as const, text: 't'.repeat(50 * 1024) };
  assert.equal(compactEventDiagnostics(text), text);
});

test('raw runner tool data is journaled without the large fields its tool already holds', () => {
  const output = 'o'.repeat(350 * 1024);
  const event = {
    type: 'tool.completed' as const,
    nativeId: 'tool-1',
    tool: { name: 'Run it', kind: 'command' as const, output, status: 'completed' },
    data: {
      toolCallId: 'c'.repeat(300),
      subagentId: null,
      status: 'completed',
      usage: { inputTokens: 1, note: 'u'.repeat(300) },
      rawOutput: { output },
      content: [{ text: output }],
      _meta: { claudeCode: { toolName: 'Bash', response: output } },
    },
  };
  const compacted = compactEventDiagnostics(event);
  assert.ok(Buffer.byteLength(JSON.stringify(compacted)) <= 32 * 1024);
  const { rawOutput: _output, content: _content, ...kept } = event.data;
  assert.deepEqual(compacted.data, { ...kept, _meta: { claudeCode: { toolName: 'Bash' } } });
  assert.match(String(compacted.tool!.output), /native tool payload truncated/);

  const plain = { ...event, tool: { name: 'shell', output: 'ok' }, data: { status: 'completed' } };
  assert.equal(compactEventDiagnostics(plain), plain);
  // Other events keep theirs: a request's data is what its approval shows.
  const request = {
    type: 'approval.requested' as const,
    data: { toolName: 'Bash', input: { command: 'x'.repeat(1_000) } },
  };
  assert.equal(compactEventDiagnostics(request), request);
});

test('closing a stopped failed session closes it and keeps its error', async () => {
  const state = makeState();
  try {
    const record = makeRecord(
      makeInfo('broken', { state: 'failed', processStopped: true, error: 'runner exited' }),
    );
    state.sessions.set(record.info.id, record);
    persistRecord(state, record);
    await closeSession(state, OWNER, 'broken');
    assert.equal(record.info.state, 'closed');
    assert.equal(record.info.error, 'runner exited');
    const replayed = replayJournal(state, join(state.root, 'broken.journal'))!;
    assert.deepEqual([replayed.info.state, replayed.info.error], ['closed', 'runner exited']);
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});

/** A pid that existed and has exited. */
function exitedPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], {
    encoding: 'utf8',
  });
  return Number(child.stdout.trim());
}

test('a session an older host stopped loses its manual-verification text, on load and on read', () => {
  const strict =
    'Native host stopped. Verify the old process group is stopped, then explicitly resume the saved native identity.';
  const state = makeState();
  try {
    const lost = { state: 'failed', processPid: exitedPid(), processStopped: true } as const;
    const saved: Array<[string, Partial<NativeSessionInfo>]> = [
      ['resumable', { resumesOnInput: true, error: strict }],
      ['otherError', { resumesOnInput: true, error: 'Out of credits' }],
      ['unconfirmed', { resumesOnInput: true, error: strict, processStopped: undefined }],
      ['worker', { workerManaged: true, workerLeaseId: 'lease', error: strict }],
    ];
    for (const [id, info] of saved) {
      const record = makeRecord(makeInfo(id, { ...lost, recovery: strict, ...info }));
      state.sessions.set(id, record);
      persistRecord(state, record);
    }
    const next = makeState(state.root);
    loadPersistedSessions(next, () => assert.fail('every session had ended'));
    const check = () => {
      const copy = (id: string) => {
        const { recovery, error } = next.sessions.get(id)!.info;
        return [recovery, error];
      };
      assert.match(copy('resumable')[0]!, /confirmed stopped\. Send a message to resume/);
      assert.equal(copy('resumable')[1], 'Native host stopped mid-turn.');
      assert.match(copy('otherError')[0]!, /confirmed stopped\. Send a message to resume/);
      assert.equal(copy('otherError')[1], 'Out of credits');
      for (const id of ['unconfirmed', 'worker']) assert.deepEqual(copy(id), [strict, strict], id);
    };
    check();
    for (const record of next.sessions.values()) hydrateRecord(next, record);
    check();
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});

test('a host crash closes cleanly idle standalone sessions and fails interrupted ones and workers', () => {
  const state = makeState();
  try {
    const dead = exitedPid();
    const leftRunning = (id: string, info: Partial<NativeSessionInfo>) => {
      const record = makeRecord(
        makeInfo(id, { processPid: dead, processIdentity: 'gone', ...info }),
      );
      record.processes = [{ pid: dead, parent: 1, group: dead, identity: 'gone' }];
      return record;
    };
    const idle = leftRunning('idle', { state: 'idle' });
    const running = leftRunning('running', { state: 'running' });
    const waiting = leftRunning('waiting', { state: 'waiting' });
    const queued = leftRunning('queued', { state: 'idle' });
    const worker = leftRunning('worker', {
      state: 'idle',
      workerManaged: true,
      workerLeaseId: 'lease-1',
    });
    queued.commands.set('c1', {
      commandId: 'c1',
      generation: 'gen-1',
      state: 'pending',
      submitted: false,
      accepted: false,
      queued: true,
      text: 'next',
    });
    // Idle, but nothing recorded its process tree: its stop is unconfirmed.
    const orphan = leftRunning('orphan', { state: 'idle' });
    delete orphan.processes;
    const unconfirmed = leftRunning('unconfirmed', { state: 'running' });
    delete unconfirmed.processes;
    // The previous supervisor already confirmed this one's stop.
    const confirmed = leftRunning('confirmed', { state: 'running', processStopped: true });
    // Only whoever set its environment can resume it.
    const withEnv = leftRunning('withEnv', { state: 'running', processStopped: true });
    withEnv.context = { ...withEnv.context, sessionEnvDigest: 'digest' };
    const all = [idle, running, waiting, queued, worker, orphan, unconfirmed, confirmed, withEnv];
    for (const record of all) {
      state.sessions.set(record.info.id, record);
      persistRecord(state, record);
    }
    waiting.pendingRequests.set('gen-1:r', {
      sessionId: 'waiting',
      generation: 'gen-1',
      sequence: 1,
      at: '2026-12-17T00:00:00.000Z',
      type: 'approval.requested',
      request: { id: 'gen-1:r', title: 'approve' },
    });
    persistRecord(state, waiting);

    // The next host loads them after an unplanned stop: no graceful marker, no retired host.
    const next = makeState(state.root);
    const stopped = new HostStoppedSessions(next);
    loadPersistedSessions(next, (record) => stopped.add(record, undefined));
    const after = (id: string) => next.sessions.get(id)!.info;
    assert.equal(after('idle').state, 'closed');
    assert.equal(after('idle').error, undefined);
    assert.equal(after('idle').processStopped, true);
    assert.equal(after('idle').resumesOnInput, true);
    assert.match(after('idle').recovery!, /stopped while this session was idle/);
    assert.equal(after('orphan').state, 'closed');
    assert.match(after('orphan').recovery!, /Verify its old process group is stopped/);
    // A worker's run decides what happens to it, idle or not.
    for (const id of all
      .map(({ info }) => info.id)
      .filter((id) => !['idle', 'orphan'].includes(id))) {
      assert.equal(after(id).state, 'failed', id);
      assert.ok(Date.parse(after(id).hostStoppedAt!) <= Date.now(), id);
    }
    // A message resumes these in place, and nothing about their old process is left to verify.
    for (const id of ['running', 'waiting', 'queued', 'confirmed']) {
      assert.deepEqual([after(id).processStopped, after(id).resumesOnInput], [true, true], id);
      assert.match(after(id).recovery!, /confirmed stopped\. Send a message to resume/, id);
      assert.equal(after(id).error, 'Native host stopped mid-turn.', id);
    }
    for (const id of ['worker', 'unconfirmed', 'withEnv'])
      assert.match(after(id).recovery!, /Native host stopped\. Verify/, id);
    assert.equal(after('worker').resumesOnInput, undefined);
    assert.equal(after('withEnv').resumesOnInput, undefined);
    assert.equal(after('unconfirmed').processStopped, undefined);
    // Closed for good, it no longer resumes on a message.
    stopped.cancel(after('confirmed').ownerPrincipalId, 'confirmed');
    assert.match(after('confirmed').recovery!, /Native host stopped\. Verify/);
    // A host that dies before the resume succeeded leaves the time of the first stop.
    const first = '2026-12-17T00:00:00.000Z';
    const resuming = leftRunning('resuming', {
      state: 'running',
      workerManaged: true,
      workerLeaseId: 'lease-2',
      hostStoppedAt: first,
    });
    persistRecord(next, resuming);
    const later = makeState(state.root);
    const again = new HostStoppedSessions(later);
    loadPersistedSessions(later, (record) => again.add(record, undefined));
    assert.equal(later.sessions.get('resuming')!.info.hostStoppedAt, first);
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});
