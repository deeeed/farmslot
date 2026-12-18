import assert from 'node:assert/strict';
import {
  chmodSync,
  closeSync,
  openSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import type { NativeSessionEvent } from '@farmslot/protocol';

import { sameCommandInput } from './command-receipts.js';
import { loadPersistedSessions, persistRecord } from './journal.js';
import { listSessions } from './session-control.js';
import { makeInfo, makeState, OWNER } from './session-state.test-support.js';
import type { JournalEntry, StoredCommand } from './types.js';

// ACTIVE_JOURNAL_MIB=512 replays a 500 MB+ journal; the default keeps the test fast.
const JOURNAL_MIB = Number(process.env.ACTIVE_JOURNAL_MIB) || 32;
const PROMPT_BYTES = 32 * 1024;
const MIB = 1024 * 1024;

setFlagsFromString('--expose-gc');
const gc: unknown = runInNewContext('gc');

function heapUsed(): number {
  if (typeof gc !== 'function') throw new Error('--expose-gc did not take effect');
  gc();
  gc();
  return process.memoryUsage().heapUsed;
}

function prompt(index: number): string {
  return `${index}:`.padEnd(PROMPT_BYTES, 'p');
}

/** An active (idle, unsettled) session whose journal is mostly long prompts, one per turn. */
function writeActiveJournal(root: string, id: string): { path: string; commands: number } {
  const path = join(root, `${id}.journal`);
  const fd = openSync(path, 'w', 0o600);
  let bytes = 0;
  let sequence = 0;
  let commands = 0;
  const write = (entry: JournalEntry) => {
    const line = `${JSON.stringify(entry)}\n`;
    bytes += writeSync(fd, line);
  };
  try {
    write({ info: makeInfo(id), context: {} });
    while (bytes < JOURNAL_MIB * MIB) {
      const commandId = `cmd-${commands++}`;
      const base = {
        generation: 'gen-1',
        commandId,
        text: prompt(commands),
        submitted: true,
        accepted: true,
      };
      const event = (type: NativeSessionEvent['type']): NativeSessionEvent => ({
        sessionId: id,
        generation: 'gen-1',
        sequence: ++sequence,
        at: '2026-12-18T00:00:00.000Z',
        type,
        commandId,
      });
      write({ commands: [{ ...base, state: 'accepted' }], event: event('command.submitted') });
      write({
        commands: [{ ...base, state: 'completed', outcome: 'completed' }],
        event: event('turn.completed'),
      });
    }
  } finally {
    closeSync(fd);
  }
  return { path, commands };
}

test('an oversized active journal replays with bounded command memory and stays idempotent', () => {
  const state = makeState();
  try {
    const id = 'active-lead';
    const { path, commands } = writeActiveJournal(state.root, id);
    const journalBytes = statSync(path).size;
    const before = heapUsed();
    loadPersistedSessions(state, () => {});
    const record = state.sessions.get(id)!;
    const grown = heapUsed() - before;

    if (process.env.ACTIVE_JOURNAL_MIB)
      console.log(
        `[active-journal] ${Math.round(journalBytes / MIB)} MiB journal, ${commands} commands: ` +
          `heap +${Math.round(grown / MIB)} MiB, rss ${Math.round(process.memoryUsage().rss / MIB)} MiB`,
      );
    assert.equal(record.commands.size, commands);
    let retainedText = 0;
    for (const command of record.commands.values()) retainedText += command.text.length;
    // Only the receipt window keeps its prompts; every older spent prompt is released.
    assert.ok(retainedText <= 100 * PROMPT_BYTES, `${retainedText} prompt bytes retained`);
    const totalText = commands * PROMPT_BYTES;
    // The receipt window (receipt and persisted encoding) plus a small digest per older command:
    // independent of how many prompt bytes the journal holds.
    const bound = 3 * 100 * PROMPT_BYTES + commands * 2048;
    assert.ok(
      grown < bound,
      `heap grew ${Math.round(grown / MIB)} MiB replaying ${Math.round(journalBytes / MIB)} MiB ` +
        `(${Math.round(totalText / MIB)} MiB of prompts)`,
    );

    // A released command still answers a retry: same input matches, different input does not.
    const oldest: StoredCommand = record.commands.get('cmd-0')!;
    assert.equal(oldest.text, '');
    assert.ok(oldest.inputDigest);
    assert.equal(sameCommandInput(oldest, prompt(1), undefined), true);
    assert.equal(sameCommandInput(oldest, prompt(2), undefined), false);
    const newest = record.commands.get(`cmd-${commands - 1}`)!;
    assert.equal(newest.text, prompt(commands));

    // The list row reports growth from journal metadata only.
    const [row] = listSessions(state, OWNER);
    assert.equal(row?.journalBytes, journalBytes);
    assert.ok(row?.startedAt);
    assert.equal(row?.turnCount, commands);
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});

test('a queued command that left the window releases its prompt when it completes in place', () => {
  const state = makeState();
  try {
    const id = 'queued-lead';
    const path = join(state.root, `${id}.journal`);
    const queued = Array.from({ length: 150 }, (_, index) => ({
      generation: 'gen-1',
      commandId: `queued-${index}`,
      text: prompt(index),
      state: 'pending' as const,
      submitted: false,
      accepted: false,
      queued: true,
    }));
    writeFileSync(
      path,
      `${[{ info: makeInfo(id), context: {} }, { commands: queued }].map((entry) => JSON.stringify(entry)).join('\n')}\n`,
      { mode: 0o600 },
    );
    loadPersistedSessions(state, () => {});
    const record = state.sessions.get(id)!;
    const oldest = record.commands.get('queued-0')!;
    // Still queued: its prompt must survive leaving the window.
    assert.equal(oldest.text, prompt(0));
    // The host submits and completes it in place, as `events.ts` does, then persists.
    Object.assign(oldest, { queued: false, submitted: true, accepted: true, state: 'completed' });
    // A failed append releases nothing: a caller that restores the queue finds its prompt whole.
    chmodSync(path, 0o400);
    assert.throws(() => persistRecord(state, record), /EACCES/);
    assert.equal(oldest.text, prompt(0));
    chmodSync(path, 0o600);
    persistRecord(state, record);
    assert.equal(oldest.text, '');
    assert.equal(sameCommandInput(oldest, prompt(0), undefined), true);
    // The release is journaled, so a replay starts from the released command.
    state.sessions.clear();
    loadPersistedSessions(state, () => {});
    assert.equal(state.sessions.get(id)!.commands.get('queued-0')!.text, '');
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});
