import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type {
  NativeCommandReceipt,
  NativeSessionEvent,
  NativeSessionInfo,
} from '@farmslot/protocol';

import { eventCount, RETAINED_EVENTS } from './manager/event-window.js';
import type { SessionRecord } from './manager/types.js';
import { sessionRecordOf } from './durability.test-support.js';
import { NativeSessionManager } from './manager.js';

const CAPABILITIES: NativeSessionInfo['capabilities'] = {
  modes: ['default'],
  streaming: true,
  tools: true,
  approvals: true,
  questions: true,
  interrupt: true,
  resume: true,
};

function makeInfo(
  id: string,
  cwd: string,
  overrides: Partial<NativeSessionInfo> = {},
): NativeSessionInfo {
  return {
    id,
    generation: 'gen-1',
    hostPid: process.pid,
    processStopped: true,
    runner: 'codex',
    nativeSessionId: id,
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    accountContextId: 'default',
    cwd,
    executable: 'codex',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    capabilities: CAPABILITIES,
    state: 'running',
    ...overrides,
  };
}

function makeCommand(
  commandId: string,
  generation: string,
  overrides: Partial<NativeCommandReceipt & { text: string; leaseId?: string }> = {},
) {
  return {
    commandId,
    generation,
    text: `Prompt for ${commandId}`,
    state: 'completed' as const,
    submitted: true,
    accepted: true,
    ...overrides,
  };
}

function journalEvents(sessionId: string, generation: string) {
  let sequence = 0;
  return (
    fields: Pick<NativeSessionEvent, 'type'> & Partial<NativeSessionEvent>,
  ): NativeSessionEvent => ({
    sessionId,
    generation,
    sequence: ++sequence,
    at: '2026-12-08T00:00:00Z',
    ...fields,
  });
}

function buildLargeSettledJournalLines(
  id: string,
  cwd: string,
): {
  lines: string[];
  totalEvents: number;
  totalTurns: number;
  totalProcesses: number;
} {
  const info = makeInfo(id, cwd, { state: 'running', processStopped: false });
  const lines: string[] = [];
  const event = journalEvents(id, info.generation);

  lines.push(
    JSON.stringify({
      info,
      context: { workspace: cwd },
      pending: [],
      event: event({ type: 'session.started' }),
    }),
  );

  // Include a large burst of incremental process observations (formerly O(P^2) in journalProcesses).
  const totalProcesses = 2_000;
  for (let i = 0; i < totalProcesses; i++) {
    lines.push(
      JSON.stringify({
        processesAdded: [
          { pid: 10_000 + i, parent: 1, group: 10_000, identity: 'Mon Dec 8 00:00:00 2026' },
        ],
      }),
    );
  }

  // Emit 120 turns (~10,000+ journal entries total) with opening prompt, usage, subagent, and deltas.
  const totalTurns = 120;
  for (let turn = 0; turn < totalTurns; turn++) {
    const commandId = `cmd-${turn}`;
    const promptText =
      turn === 0
        ? 'Opening prompt that must stay pinned across >400-event eviction'
        : `Follow-up prompt ${turn}`;
    const append = (fields: Pick<NativeSessionEvent, 'type'> & Partial<NativeSessionEvent>) =>
      lines.push(JSON.stringify({ event: event({ commandId, ...fields }) }));
    lines.push(
      JSON.stringify({
        info,
        commands: [makeCommand(commandId, info.generation, { text: promptText, state: 'pending' })],
        event: event({ type: 'command.submitted', commandId, text: promptText }),
      }),
    );
    if (turn === 0) {
      append({
        type: 'tool.started',
        nativeId: 'sa-early',
        tool: { name: 'Agent', title: 'Early subagent scan' },
      });
      append({
        type: 'tool.completed',
        nativeId: 'sa-early',
        at: '2026-12-08T00:00:05Z',
        tool: { name: 'Agent', status: 'completed' },
      });
    }
    for (let i = 0; i < 65; i++) append({ type: 'text.delta', text: `turn-${turn}-chunk-${i} ` });
    const nativeId = `bash-${turn}`;
    append({
      type: 'tool.started',
      nativeId,
      tool: { name: 'bash', kind: 'command', command: 'echo ok', status: 'in_progress' },
    });
    for (let i = 0; i < 5; i++)
      append({ type: 'tool.output.delta', nativeId, chunk: `out-${turn}-${i}\n` });
    append({ type: 'turn.usage', usage: { inputTokens: 1_000, outputTokens: 250, costUsd: 0.01 } });
    lines.push(
      JSON.stringify({
        info: { ...info, state: 'idle' },
        commands: [
          makeCommand(commandId, info.generation, { text: promptText, outcome: 'completed' }),
        ],
        event: event({ type: 'turn.completed', commandId, status: 'completed' }),
      }),
    );
  }
  const closed = event({ type: 'session.closed' });
  lines.push(
    JSON.stringify({
      info: { ...info, state: 'closed', processStopped: true },
      pending: [],
      event: closed,
    }),
  );
  return { lines, totalEvents: closed.sequence, totalTurns, totalProcesses };
}

test('large settled journal without summary loads dormant in <1s and hydrates accurately in <2s', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'native-startup-perf-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  mkdirSync(state, { mode: 0o700 });

  const id = randomUUID();
  const built = buildLargeSettledJournalLines(id, root);
  assert.ok(built.lines.length >= 10_000, `expected >= 10,000 lines, got ${built.lines.length}`);
  const journalPath = join(state, `${id}.journal`);
  writeFileSync(journalPath, `${built.lines.join('\n')}\n`, { mode: 0o600 });

  // 1. Cold startup without pre-existing summary must fast-path into a dormant record and write summary.
  const startCold = performance.now();
  const manager = new NativeSessionManager(state);
  const coldMs = performance.now() - startCold;
  assert.ok(coldMs < 1_000, `expected cold startup <1000ms, got ${Math.round(coldMs)}ms`);

  const summaryFile = join(state, 'summaries', `${id}.json`);
  assert.equal(existsSync(summaryFile), true, 'cold startup must persist summaries/<id>.json');

  const rawRecord = sessionRecordOf(manager, id) as Pick<SessionRecord, 'events' | 'eventWindow'>;
  assert.equal(
    rawRecord.events.length,
    0,
    'dormant record must not retain events before hydration',
  );
  assert.deepEqual(
    manager.list('owner').map((item) => ({
      id: item.id,
      state: item.state,
      processStopped: item.processStopped,
    })),
    [{ id, state: 'closed', processStopped: true }],
  );

  // 2. Subsequent startup hits the persisted summary without touching the journal file.
  if (process.getuid?.() !== 0) {
    chmodSync(journalPath, 0o000);
    try {
      const warm = new NativeSessionManager(state);
      assert.equal(warm.list('owner').length, 1);
    } finally {
      chmodSync(journalPath, 0o600);
    }
  }

  // 3. Hydrating the 10,000+ entry journal completes cleanly in <2s with exact fidelity.
  const startHydrate = performance.now();
  // A receipt lookup replays the session; reading a page or opening it alone would not.
  const oldest = manager.commandStatus('owner', id, 'cmd-0');
  const page = manager.read('owner', id, 0, 5);
  const conversation = manager.conversation('owner', id);
  const hydrateMs = performance.now() - startHydrate;
  assert.ok(hydrateMs < 2_000, `expected hydration <2000ms, got ${Math.round(hydrateMs)}ms`);

  // Hydration keeps only a bounded recent window; the count still covers every event.
  assert.equal(eventCount(rawRecord), built.totalEvents);
  assert.ok(rawRecord.events.length <= RETAINED_EVENTS);
  assert.equal(page.events.length, 5);
  assert.equal(page.commands.length, 100);
  assert.equal(page.commands[0]?.commandId, 'cmd-20');
  assert.equal(page.commands.at(-1)?.commandId, 'cmd-119');
  assert.equal(oldest.receipt?.state, 'completed');

  const hydratedRecord = sessionRecordOf(manager, id) as { processes?: unknown[] };
  assert.equal(hydratedRecord.processes?.length, built.totalProcesses);

  const reset = conversation.resume();
  assert.equal(reset.kind, 'reset');
  if (reset.kind === 'reset') {
    assert.equal(reset.cursor.sequence, built.totalEvents);
    assert.equal(reset.snapshot.truncated, true);
    assert.equal(reset.snapshot.openingPrompt?.commandId, 'cmd-0');
    assert.equal(
      reset.snapshot.openingPrompt?.text,
      'Opening prompt that must stay pinned across >400-event eviction',
    );
    assert.equal(reset.snapshot.analytics?.turnsWithUsage, built.totalTurns);
    assert.equal(reset.snapshot.analytics?.totalTokens, built.totalTurns * 1_250);
    assert.ok(
      Math.abs((reset.snapshot.analytics?.reportedCostUsd ?? 0) - built.totalTurns * 0.01) < 1e-6,
    );
    assert.equal(reset.snapshot.analytics?.subagentCount, 1);
    assert.equal(reset.snapshot.analytics?.subagents?.[0]?.label, 'Early subagent scan');
  }
});

test('unsettled journals recover on startup and stopped-idle retirement writes a summary', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'native-unsettled-recovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  mkdirSync(state, { mode: 0o700 });
  const at = '2026-12-08T00:00:00Z';

  // Case A: running session without processStopped recovers to failed, no summary written.
  const runningId = randomUUID();
  const runningInfo = makeInfo(runningId, root, { state: 'running', processStopped: false });
  writeFileSync(
    join(state, `${runningId}.journal`),
    `${JSON.stringify({
      info: runningInfo,
      context: {},
      commands: [makeCommand('cmd-in-flight', 'gen-1', { state: 'pending', accepted: false })],
      event: { sessionId: runningId, generation: 'gen-1', sequence: 1, at, type: 'turn.started' },
    })}\n`,
    { mode: 0o600 },
  );

  // Case B: idle session stopped by supervisor retirement (processStopped: true) closes without
  // an error, as nothing was in flight, and writes summaries/<id>.json so the next startup loads
  // it dormant.
  const retiredId = randomUUID();
  const retiredInfo = makeInfo(retiredId, root, { state: 'idle', processStopped: true });
  writeFileSync(
    join(state, `${retiredId}.journal`),
    `${JSON.stringify({
      info: retiredInfo,
      context: {},
      event: {
        sessionId: retiredId,
        generation: 'gen-1',
        sequence: 1,
        at,
        type: 'session.started',
      },
    })}\n`,
    { mode: 0o600 },
  );

  // Case C: closed session with processStopped: true but a still-pending request stays unsettled.
  const pendingId = randomUUID();
  const pendingInfo = makeInfo(pendingId, root, { state: 'closed', processStopped: true });
  const pendingEvent: NativeSessionEvent = {
    sessionId: pendingId,
    generation: 'gen-1',
    sequence: 1,
    at,
    type: 'approval.requested',
    nativeId: 'req-1',
    request: { id: 'gen-1:req-1', title: 'Approve?' },
  };
  writeFileSync(
    join(state, `${pendingId}.journal`),
    `${JSON.stringify({
      info: pendingInfo,
      context: {},
      pending: [pendingEvent],
      event: pendingEvent,
    })}\n`,
    { mode: 0o600 },
  );

  const manager = new NativeSessionManager(state);

  assert.equal(manager.inspect('owner', runningId).state, 'failed');
  assert.equal(
    manager.commandStatus('owner', runningId, 'cmd-in-flight').receipt?.state,
    'unknown',
  );
  assert.equal(existsSync(join(state, 'summaries', `${runningId}.json`)), false);

  assert.equal(manager.inspect('owner', retiredId).state, 'closed');
  assert.equal(manager.inspect('owner', retiredId).error, undefined);
  assert.equal(
    existsSync(join(state, 'summaries', `${retiredId}.json`)),
    true,
    'retired idle session with processStopped=true must write summary upon settling',
  );

  const pendingRead = manager.read('owner', pendingId, 0, 10);
  assert.equal(pendingRead.pendingRequests.length, 1);
  assert.equal(pendingRead.pendingRequests[0]?.request?.id, 'gen-1:req-1');
  assert.equal(existsSync(join(state, 'summaries', `${pendingId}.json`)), false);
});

test('worker-managed journals preserve exact multi-lease and multi-generation scoping on replay', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'native-worker-replay-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  mkdirSync(state, { mode: 0o700 });

  const id = randomUUID();
  const lease1 = randomUUID();
  const lease2 = randomUUID();
  const at = '2026-12-08T00:00:00Z';
  const lines: string[] = [];
  let seq = 0;

  const pushLeaseTurn = (
    leaseId: string,
    generation: string,
    commandId: string,
    promptText: string,
    toolEvents: number,
    inputTokens: number,
  ) => {
    const info = makeInfo(id, root, {
      generation,
      workerManaged: true,
      workerLeaseId: leaseId,
      state: 'running',
      processStopped: false,
    });
    const cmd = makeCommand(commandId, generation, { text: promptText, leaseId });
    lines.push(
      JSON.stringify({
        info,
        ...(seq === 0 ? { context: { worker: 'true' }, pending: [] } : {}),
        commands: [cmd],
        event: {
          sessionId: id,
          generation,
          sequence: ++seq,
          at,
          type: 'command.submitted',
          commandId,
          text: promptText,
        },
      }),
    );
    for (let i = 0; i < toolEvents; i++) {
      lines.push(
        JSON.stringify({
          event: {
            sessionId: id,
            generation,
            sequence: ++seq,
            at,
            type: 'tool.started',
            commandId,
            nativeId: `${commandId}-tool-${i}`,
            tool: { name: 'Read', title: `Read ${i}` },
          },
        }),
      );
    }
    lines.push(
      JSON.stringify({
        event: {
          sessionId: id,
          generation,
          sequence: ++seq,
          at,
          type: 'turn.usage',
          commandId,
          usage: { inputTokens, outputTokens: 100 },
        },
      }),
    );
    lines.push(
      JSON.stringify({
        info: { ...info, state: 'idle' },
        event: {
          sessionId: id,
          generation,
          sequence: ++seq,
          at,
          type: 'turn.completed',
          commandId,
          status: 'completed',
        },
      }),
    );
  };

  // Window 1: (lease1, gen-1) -> 415 events (>400 so openingPrompt pins across eviction)
  pushLeaseTurn(lease1, 'gen-1', 'cmd-l1', 'Lease 1 prompt', 412, 1_000);
  const endLease1Gen1 = seq;
  // Window 2: (lease2, gen-1) -> 20 events
  pushLeaseTurn(lease2, 'gen-1', 'cmd-l2-g1', 'Lease 2 gen-1 prompt', 17, 2_000);
  const endLease2Gen1 = seq;
  // Window 3: (lease2, gen-2) -> 420 events (>400 so openingPrompt pins across eviction)
  pushLeaseTurn(lease2, 'gen-2', 'cmd-l2-g2', 'Lease 2 gen-2 prompt', 417, 4_000);
  const endLease2Gen2 = seq;

  lines.push(
    JSON.stringify({
      info: makeInfo(id, root, {
        generation: 'gen-2',
        workerManaged: true,
        workerLeaseId: lease2,
        state: 'closed',
        processStopped: true,
      }),
      pending: [],
      event: { sessionId: id, generation: 'gen-2', sequence: ++seq, at, type: 'session.closed' },
    }),
  );
  const finalSeq = seq;

  writeFileSync(join(state, `${id}.journal`), `${lines.join('\n')}\n`, { mode: 0o600 });

  const manager = new NativeSessionManager(state);
  assert.equal(existsSync(join(state, 'summaries', `${id}.json`)), true);

  // Active conversation (lease2, gen-2) must be scoped strictly after endLease2Gen1.
  const activeReset = manager.conversation('owner', id, lease2, 'gen-2').resume();
  assert.equal(activeReset.kind, 'reset');
  if (activeReset.kind === 'reset') {
    assert.deepEqual(activeReset.snapshot.scope, {
      leaseId: lease2,
      startAfter: endLease2Gen1,
      endAt: finalSeq,
      released: false,
    });
    assert.equal(activeReset.snapshot.openingPrompt?.commandId, 'cmd-l2-g2');
    assert.equal(activeReset.snapshot.openingPrompt?.text, 'Lease 2 gen-2 prompt');
    assert.equal(activeReset.snapshot.analytics?.turnsWithUsage, 1);
    assert.equal(activeReset.snapshot.analytics?.totalTokens, 4_100);
    assert.deepEqual(
      activeReset.snapshot.commands.map((receipt) => receipt.commandId),
      ['cmd-l2-g2'],
    );
  }

  // Earlier windows remain frozen and scoped on demand.
  const lease1Reset = manager.conversation('owner', id, lease1, 'gen-1').resume();
  assert.equal(lease1Reset.kind, 'reset');
  if (lease1Reset.kind === 'reset') {
    assert.deepEqual(lease1Reset.snapshot.scope, {
      leaseId: lease1,
      startAfter: 0,
      endAt: endLease1Gen1,
      released: true,
    });
    assert.equal(lease1Reset.snapshot.openingPrompt?.commandId, 'cmd-l1');
    assert.equal(lease1Reset.snapshot.analytics?.totalTokens, 1_100);
    assert.deepEqual(
      lease1Reset.snapshot.commands.map((receipt) => receipt.commandId),
      ['cmd-l1'],
    );
  }

  const lease2Gen1Page = manager.readWorker('owner', id, lease2, undefined, 50, 'gen-1');
  assert.deepEqual(lease2Gen1Page.scope, {
    leaseId: lease2,
    startAfter: endLease1Gen1,
    endAt: endLease2Gen1,
    released: true,
  });
  assert.equal(lease2Gen1Page.events.length, endLease2Gen1 - endLease1Gen1);
  assert.equal(endLease2Gen2 > endLease2Gen1, true);
});

test('a 120-turn tail keeps outstanding messages without hydrating earlier tools', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'native-turn-window-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const id = randomUUID();
  const { lines, totalEvents, totalTurns } = buildLargeSettledJournalLines(id, root);
  const pending = makeCommand('waiting', 'gen-1', {
    state: 'pending',
    queued: true,
    submitted: false,
    accepted: false,
  });
  const output = 'build output\n'.repeat(3800);
  const entries = lines.map((line) => {
    const entry = JSON.parse(line);
    if (entry.event?.type === 'tool.started') entry.event.tool.output = output;
    if (entry.event?.sequence === 1) {
      entry.commands = [pending];
      entry.event = {
        ...entry.event,
        type: 'command.submitted',
        commandId: 'uncertain',
        text: 'unconfirmed',
        data: { directSteer: true },
      };
    }
    return JSON.stringify(entry);
  });
  writeFileSync(join(root, `${id}.journal`), entries.join('\n') + '\n', { mode: 0o600 });
  const times: number[] = [];
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    const manager = new NativeSessionManager(root);
    manager.read('owner', id, 0, 1);
    const page = manager.read('owner', id, 0, -1);
    const encoded = JSON.stringify(page);
    times.push(performance.now() - start);
    assert.equal(page.cursor, totalEvents);
    assert.equal(page.totalTurns, totalTurns);
    assert.deepEqual(
      page.events.filter((e) => e.type === 'command.submitted').map((e) => e.commandId),
      ['cmd-119'],
    );
    assert.equal(page.priorSubmissions?.[0]?.commandId, 'uncertain');
    assert.equal(page.session.queuedCount, 1);
    assert.equal(page.commands.find((c) => c.commandId === 'waiting')?.text, pending.text);
    assert.ok(!encoded.includes('turn-118-chunk-'));
    const record = sessionRecordOf(manager, id);
    assert.ok(record && typeof record === 'object');
    assert.deepEqual(Reflect.get(record, 'events'), []);
    assert.equal(manager.read('owner', id, 0, -10).events[0]?.commandId, 'cmd-110');
  }
  const p95 = times.sort((a, b) => a - b)[18]!;
  t.diagnostic(`120 turns, p95 ${p95.toFixed(2)} ms`);
  assert.ok(p95 < 1000);
});

test('legacy steer receipts preserve the entire running turn in a one-turn read', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'native-legacy-steer-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const delayed of [false, true]) {
    const id = randomUUID();
    const info = makeInfo(id, root, { state: 'closed' });
    const { generation } = info;
    const commands = [makeCommand('follow', generation, { steered: true })];
    const event = journalEvents(id, generation);
    const events = [
      event({ type: 'command.submitted', commandId: 'first', text: 'original' }),
      event({ type: 'turn.started', commandId: 'first', turnId: 'turn' }),
      event({ type: 'text.delta', commandId: 'first', text: 'before' }),
      event({ type: 'command.submitted', commandId: 'follow', text: 'follow-up' }),
      event({ type: 'command.accepted', commandId: 'follow', turnId: 'turn' }),
      event({ type: 'text.delta', commandId: 'first', text: 'after' }),
      event({ type: 'turn.completed', commandId: 'first', status: 'completed' }),
    ];
    const lines = events.map((event, i) =>
      JSON.stringify({ event, commands: i === (delayed ? 4 : 3) ? commands : undefined }),
    );
    lines.unshift(JSON.stringify({ info, context: {} }));
    writeFileSync(join(root, `${id}.journal`), lines.join('\n') + '\n', { mode: 0o600 });
    const manager = new NativeSessionManager(root);
    const cold = manager.read('owner', id, 0, -1);
    const full = manager.read('owner', id);
    for (const page of [
      cold,
      manager.read('owner', id, 0, -1),
      new NativeSessionManager(root).read('owner', id, 0, -1),
    ]) {
      assert.equal(page.totalTurns, 1);
      assert.deepEqual(page.events, events);
      assert.deepEqual(page.events, full.events);
      assert.deepEqual(page.commands, full.commands);
    }
  }
});
