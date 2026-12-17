import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsPromises, { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { NativeSessionEvent, NativeSessionInfo } from '@farmslot/protocol';

import {
  forEachJournalLineReverse,
  forEachJournalLineReverseSync,
  readJournalTailEntries,
  readJournalTailEvents,
  readLastJournalInfoSync,
} from './manager/journal.js';
import { replayJournal } from './manager/journal-replay.js';
import {
  makeInfo as makeSessionInfo,
  makeState,
  textEvent,
} from './manager/session-state.test-support.js';
import type { JournalEntry } from './manager/types.js';
import { readLastJournalInfoEntrySync } from './journal-tail.js';
import { appendDurable, readJournal } from './storage.js';

function makeEvent(sequence: number, text: string): NativeSessionEvent {
  return {
    sessionId: 'sess-1',
    generation: 'gen-1',
    sequence,
    at: '2026-12-06T00:00:00.000Z',
    type: 'text.delta',
    text,
  };
}

function makeInfo(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: 'sess-1',
    hostPid: 1000,
    executionNodeId: 'node-1',
    ownerPrincipalId: 'owner-1',
    accountContextId: 'acct-1',
    runner: 'codex',
    nativeSessionId: 'native-1',
    cwd: '/tmp/workspace',
    executable: '/usr/local/bin/codex',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    generation: 'gen-1',
    state: 'idle',
    capabilities: {
      modes: ['default', 'plan'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
      steer: true,
    },
    ...overrides,
  };
}

function serializeJournal(entries: JournalEntry[], trailingNewline = true): string {
  const body = entries.map((entry) => JSON.stringify(entry)).join('\n');
  return trailingNewline && body.length > 0 ? `${body}\n` : body;
}

test('reverse tail reader handles empty files, single lines, and missing trailing newlines', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'journal-tail-basic-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const emptyFile = path.join(dir, 'empty.journal');
  await writeFile(emptyFile, '');
  assert.deepEqual(await readJournalTailEvents(emptyFile, { limit: 10 }), []);
  assert.deepEqual(await readJournalTailEntries(emptyFile, { limit: 10 }), []);
  assert.equal(readLastJournalInfoSync(emptyFile), undefined);

  const singleNoNewline = path.join(dir, 'single.journal');
  const event = makeEvent(1, 'hello');
  await writeFile(singleNoNewline, JSON.stringify({ event }));
  assert.deepEqual(await readJournalTailEvents(singleNoNewline, { limit: 5 }), [event]);
  assert.deepEqual(await readJournalTailEvents(singleNoNewline, { limit: 0 }), []);

  const withBlankLines = path.join(dir, 'blank.journal');
  const e2 = makeEvent(2, 'world');
  await writeFile(
    withBlankLines,
    `\n${JSON.stringify({ event })}\n\n${JSON.stringify({ event: e2 })}\n\n`,
  );
  assert.deepEqual(await readJournalTailEvents(withBlankLines, { limit: 10 }), [event, e2]);
});

test('reverse tail reader preserves multi-byte UTF-8 characters split across arbitrary chunk boundaries', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'journal-tail-utf8-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const file = path.join(dir, 'utf8.journal');
  const texts = [
    'ASCII prefix 🚀🎉🔥 emoji burst',
    '日本語テキストと絵文字 🧪✨ テスト',
    'Café naïve résumé — ελληνικά — кириллица — العربية',
    '👩‍👩‍👧‍👦 ZWJ family + 𝄞 musical clef + 𠜎 4-byte CJK',
    'tail line ✅',
  ];
  const entries: JournalEntry[] = texts.map((text, index) => ({
    event: makeEvent(index + 1, text),
  }));
  await writeFile(file, serializeJournal(entries), 'utf8');

  // Test prime and tiny chunk sizes so multi-byte UTF-8 sequences are split mid-codepoint.
  for (const chunkBytes of [7, 13, 19, 31, 64]) {
    const events = await readJournalTailEvents(file, { chunkBytes });
    assert.deepEqual(
      events.map((event) => event.text),
      texts,
      `UTF-8 round-trip failed for chunkBytes=${chunkBytes}`,
    );
    const linesSync: string[] = [];
    forEachJournalLineReverseSync(
      file,
      (line) => {
        linesSync.push(line);
      },
      { chunkBytes },
    );
    assert.deepEqual(
      linesSync.reverse().map((line) => (JSON.parse(line) as JournalEntry).event?.text),
      texts,
      `Sync UTF-8 round-trip failed for chunkBytes=${chunkBytes}`,
    );
  }
});

test('reverse tail reader handles lines larger than multiple chunks', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'journal-tail-oversized-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const file = path.join(dir, 'oversized.journal');
  const hugePayload = '🔥'.repeat(40_000) + 'end';
  const entries: JournalEntry[] = [
    { event: makeEvent(1, 'first') },
    { event: makeEvent(2, hugePayload) },
    { event: makeEvent(3, 'last') },
  ];
  await writeFile(file, serializeJournal(entries), 'utf8');

  const tailTwo = await readJournalTailEvents(file, { limit: 2, chunkBytes: 8 * 1024 });
  assert.equal(tailTwo.length, 2);
  assert.equal(tailTwo[0]?.sequence, 2);
  assert.equal(tailTwo[0]?.text, hugePayload);
  assert.equal(tailTwo[1]?.sequence, 3);
  assert.equal(tailTwo[1]?.text, 'last');
});

test('reverse tail reader tolerates partial or malformed trailing JSONL lines', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'journal-tail-torn-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const entries: JournalEntry[] = [
    { info: makeInfo({ state: 'running', hostPid: 42, processPid: 100 }) },
    { event: makeEvent(1, 'one') },
    { event: makeEvent(2, 'two') },
  ];

  // Case 1: torn trailing write without newline.
  const tornNoNl = path.join(dir, 'torn-no-nl.journal');
  await writeFile(tornNoNl, `${serializeJournal(entries)}{"event":{"sequence":3,"text":"trunc`);
  const recoveredNoNl = await readJournalTailEvents(tornNoNl, { limit: 10, chunkBytes: 32 });
  assert.deepEqual(
    recoveredNoNl.map((event) => event.sequence),
    [1, 2],
  );

  // Case 2: malformed trailing line with newline.
  const tornWithNl = path.join(dir, 'torn-with-nl.journal');
  await writeFile(tornWithNl, `${serializeJournal(entries)}{"broken":\n`);
  const recoveredWithNl = await readJournalTailEvents(tornWithNl, { limit: 10, chunkBytes: 32 });
  assert.deepEqual(
    recoveredWithNl.map((event) => event.sequence),
    [1, 2],
  );

  // Case 3: interior malformed line fails closed by default, skips when skipMalformed=true.
  const corruptInterior = path.join(dir, 'corrupt-interior.journal');
  await writeFile(
    corruptInterior,
    `${JSON.stringify({ event: makeEvent(1, 'ok') })}\n{not-json\n${JSON.stringify({ event: makeEvent(2, 'after') })}\n`,
  );
  await assert.rejects(() => readJournalTailEvents(corruptInterior, { limit: 10 }), SyntaxError);
  const skipped = await readJournalTailEvents(corruptInterior, {
    limit: 10,
    skipMalformed: true,
  });
  assert.deepEqual(
    skipped.map((event) => event.sequence),
    [1, 2],
  );
});

test('readLastJournalInfoSync finds latest info and truncates torn tails across chunk boundaries', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'journal-tail-info-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const file = path.join(dir, 'session.journal');
  const firstInfo = makeInfo({ state: 'running', hostPid: 111, processPid: 222 });
  const latestInfo = makeInfo({ state: 'idle', hostPid: 333, processPid: 444 });
  const validContent = serializeJournal([
    { info: firstInfo },
    { event: makeEvent(1, 'a'.repeat(500)) },
    { info: latestInfo },
    { event: makeEvent(2, 'b'.repeat(500)) },
  ]);
  // Torn tail larger than chunkBytes (64 bytes) to prove multi-chunk truncation works.
  await writeFile(file, `${validContent}{"event":{"text":"${'x'.repeat(200)}`);

  const found = readLastJournalInfoSync(file, { chunkBytes: 64 });
  assert.deepEqual(found, latestInfo);
  assert.equal(fs.readFileSync(file, 'utf8'), validContent);

  // File with no newline at all gets truncated to 0 bytes, matching readJournal.
  const noNewlineFile = path.join(dir, 'no-newline.journal');
  await writeFile(noNewlineFile, '{"partial":true');
  assert.equal(readLastJournalInfoSync(noNewlineFile, { chunkBytes: 8 }), undefined);
  assert.equal(fs.readFileSync(noNewlineFile, 'utf8'), '');
});

test('multi-MB journal tail read matches full parse and touches only tail bytes', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'journal-tail-large-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const file = path.join(dir, 'large.journal');
  const totalEvents = 6_000;
  const padding = 'x'.repeat(650);
  const lines: string[] = [JSON.stringify({ info: makeInfo({ hostPid: 9001, processPid: 9002 }) })];
  for (let seq = 1; seq <= totalEvents; seq++) {
    if (seq === totalEvents - 5) {
      lines.push(
        JSON.stringify({
          info: makeInfo({ state: 'running', hostPid: 9001, processPid: 9003 }),
        }),
      );
    }
    lines.push(JSON.stringify({ event: makeEvent(seq, `msg-${seq}-${padding}`) }));
  }
  const content = `${lines.join('\n')}\n`;
  await writeFile(file, content, 'utf8');
  const fileBytes = Buffer.byteLength(content, 'utf8');
  assert.ok(fileBytes > 4 * 1024 * 1024, `expected >4 MiB journal, got ${fileBytes}`);

  // Reference full parse via readJournal.
  const fullEntries = readJournal(file).map((line) => JSON.parse(line) as JournalEntry);
  const fullEvents = fullEntries
    .map((entry) => entry.event)
    .filter((event): event is NativeSessionEvent => Boolean(event));

  // Verify exact equivalence for limit-only, afterSeq-only, and combined queries.
  const tail50 = await readJournalTailEvents(file, { limit: 50 });
  assert.deepEqual(tail50, fullEvents.slice(-50));

  const afterSeq = totalEvents - 25;
  const sinceRecent = await readJournalTailEvents(file, { afterSeq });
  assert.deepEqual(
    sinceRecent,
    fullEvents.filter((event) => event.sequence > afterSeq),
  );

  const boundedSince = await readJournalTailEvents(file, { afterSeq, limit: 10 });
  assert.deepEqual(
    boundedSince,
    fullEvents.filter((event) => event.sequence > afterSeq).slice(-10),
  );

  // Verify reverse reader stops early and touches only tail chunks (<< fileBytes).
  let syncBytesRead = 0;
  const originalReadSync = fs.readSync;
  t.mock.method(fs, 'readSync', (...args: Parameters<typeof originalReadSync>) => {
    const bytes = originalReadSync(...args);
    syncBytesRead += bytes;
    return bytes;
  });
  let asyncBytesRead = 0;
  const originalOpen = fsPromises.open;
  t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof originalOpen>) => {
    const handle = await originalOpen(...args);
    const originalRead = handle.read.bind(handle);
    handle.read = (async (...readArgs: Parameters<typeof handle.read>) => {
      const result = await originalRead(...readArgs);
      asyncBytesRead += result.bytesRead;
      return result;
    }) as typeof handle.read;
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const latestInfo = readLastJournalInfoSync(file);
  assert.equal(latestInfo?.processPid, 9003);
  assert.ok(syncBytesRead > 0, 'expected sync read spy to record bytes read');
  assert.ok(
    syncBytesRead <= 128 * 1024,
    `expected readLastJournalInfoSync to read <= 128 KiB, read ${syncBytesRead} of ${fileBytes}`,
  );

  // Verify async tail reader touches only tail chunks on afterSeq stop.
  const tailAfterRecent = await readJournalTailEvents(file, { afterSeq, chunkBytes: 64 * 1024 });
  assert.equal(tailAfterRecent.length, 25);
  assert.ok(asyncBytesRead > 0, 'expected async read spy to record bytes read');
  assert.ok(
    asyncBytesRead <= 128 * 1024,
    `expected readJournalTailEvents to read <= 128 KiB, read ${asyncBytesRead} of ${fileBytes}`,
  );

  let linesVisited = 0;
  await forEachJournalLineReverse(
    file,
    (line) => {
      linesVisited++;
      const parsed = JSON.parse(line) as JournalEntry;
      if (parsed.event && parsed.event.sequence <= afterSeq) return false;
      return true;
    },
    { chunkBytes: 64 * 1024 },
  );
  // 25 events after afterSeq + 1 info entry + 1 stopping event = 27 lines visited out of 6,002.
  assert.equal(linesVisited, 27);
});

test('afterSeq early stop spans multiple session generations monotonically', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'journal-tail-gen-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const file = path.join(dir, 'multi-gen.journal');
  const entries: JournalEntry[] = [
    { info: makeInfo({ generation: 'gen-1' }) },
    ...Array.from({ length: 10 }, (_, i) => ({
      event: { ...makeEvent(i + 1, `g1-${i + 1}`), generation: 'gen-1' },
    })),
    { info: makeInfo({ generation: 'gen-2' }) },
    ...Array.from({ length: 10 }, (_, i) => ({
      event: { ...makeEvent(i + 11, `g2-${i + 11}`), generation: 'gen-2' },
    })),
  ];
  await writeFile(file, serializeJournal(entries), 'utf8');

  const across = await readJournalTailEvents(file, { afterSeq: 8, chunkBytes: 128 });
  assert.deepEqual(
    across.map((e) => [e.generation, e.sequence]),
    [
      ['gen-1', 9],
      ['gen-1', 10],
      ['gen-2', 11],
      ['gen-2', 12],
      ['gen-2', 13],
      ['gen-2', 14],
      ['gen-2', 15],
      ['gen-2', 16],
      ['gen-2', 17],
      ['gen-2', 18],
      ['gen-2', 19],
      ['gen-2', 20],
    ],
  );
});

test('the latest info reads only the tail by default, and a stop record keeps the compact catalog', async (t) => {
  const state = makeState();
  t.after(() => fs.rmSync(state.root, { recursive: true, force: true }));
  const catalog = Array.from({ length: 40 }, (_, index) => ({
    name: `skill-${index}`,
    description: 'd'.repeat(100),
    source: 'runner' as const,
  }));
  const info = makeSessionInfo('compact', { availableCommands: catalog, state: 'running' });
  const { availableCommands: _left, ...compact } = info;
  const file = path.join(state.root, 'compact.journal');
  const lines: JournalEntry[] = [{ info, context: {} }];
  for (let sequence = 1; sequence <= 4_000; sequence++) {
    lines.push({ event: textEvent('compact', sequence, 'x'.repeat(1_000)) });
    if (sequence % 50 === 0) lines.push({ info: compact, sameAvailableCommands: true });
  }
  await writeFile(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  const fileBytes = fs.statSync(file).size;

  let bytesRead = 0;
  const readSync = fs.readSync;
  t.mock.method(fs, 'readSync', (...args: Parameters<typeof readSync>) => {
    const bytes = readSync(...args);
    bytesRead += bytes;
    return bytes;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  // The default reads only the tail entry.
  const latest = readLastJournalInfoEntrySync(file)!;
  assert.ok(bytesRead <= 128 * 1024, `tail-only read ${bytesRead} of ${fileBytes} bytes`);
  assert.equal(latest.sameAvailableCommands, true);
  assert.equal(latest.info.availableCommands, undefined);
  // Resolving the catalog is what walks back to the whole info.
  assert.deepEqual(readLastJournalInfoSync(file)?.availableCommands, undefined);
  assert.deepEqual(
    readLastJournalInfoSync(file, { resolveCommands: true })?.availableCommands,
    catalog,
  );

  // The supervisor's stop record keeps the marker: replay restores the original catalog.
  appendDurable(file, {
    info: { ...latest.info, processStopped: true },
    sameAvailableCommands: latest.sameAvailableCommands,
  });
  const replayed = replayJournal(state, file)!;
  assert.deepEqual(replayed.info.availableCommands, catalog);
  assert.equal(replayed.info.processStopped, true);
});
