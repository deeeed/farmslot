import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import type { NativeSessionEvent, NativeSessionReadResult } from '@farmslot/protocol';
import { nativeTimeline } from '@farmslot/protocol/client-cache';

import { MAX_DIGEST_CHARS, nextChapterBatch, parseChapterReply } from './session-outline.js';
import { OutlineEngine } from './session-outline-engine.js';
import { OutlineStore, type OutlineTarget } from './session-outline-store.js';

const root = mkdtempSync(path.join(tmpdir(), 'session-outline-'));
after(() => rmSync(root, { recursive: true, force: true }));

const MODEL = 'litellm/small';
const MINUTE_MS = 60_000;
const AT = '2026-01-01T00:00:00.000Z';
const start = Date.parse(AT);

type Body = Partial<NativeSessionEvent> & Pick<NativeSessionEvent, 'type'>;
const journal = (bodies: readonly Body[]): NativeSessionEvent[] =>
  bodies.map((body, index) => ({
    sessionId: 'session',
    generation: 'one',
    sequence: index + 1,
    at: AT,
    ...body,
  }));
const turn = (index: number, answers = 1): Body[] => [
  { type: 'command.submitted', commandId: `c${index}`, text: `Request ${index}` },
  ...Array.from({ length: answers }, (_, part) => ({
    type: 'text.delta' as const,
    commandId: `c${index}`,
    nativeId: `m${index}`,
    text: `part ${part} `,
  })),
];
const turns = (count: number, answers = 1) =>
  Array.from({ length: count }, (_, index) => turn(index + 1, answers)).flat();
const numbered = (prompt: string) => [...prompt.matchAll(/^(\d+)\. /gm)].map(([, n]) => Number(n));
/** One chapter for every `size` steps of the digest. */
const titleEvery = (size: number) => (prompt: string) =>
  JSON.stringify({
    chapters: numbered(prompt)
      .filter((n) => (n - 1) % size === 0)
      .map((first) => ({ first, title: `Chapter at ${first}` })),
  });

let sessions = 0;
function engineOver(events: NativeSessionEvent[], answer: (prompt: string) => string) {
  const store = new OutlineStore(path.join(root, 'state'));
  const target: OutlineTarget = {
    owner: 'alice',
    executionNodeId: 'local',
    sessionId: `session-${(sessions += 1)}`,
  };
  const world = { events, state: 'idle', now: start, answer };
  const prompts: string[] = [];
  let published = 0;
  const engine = new OutlineEngine(store, {
    now: () => world.now,
    readPage: async (_target, { after: from = 0, limit }) => {
      const page = world.events.filter(({ sequence }) => sequence > from).slice(0, limit);
      const cursor = page.at(-1)?.sequence ?? from;
      return {
        session: { state: world.state, generation: world.events[0]?.generation ?? 'one' },
        events: page,
        cursor,
        hasMore: cursor < (world.events.at(-1)?.sequence ?? 0),
      } as NativeSessionReadResult;
    },
    askModel: async (_model, prompt) => {
      prompts.push(prompt);
      return world.answer(prompt);
    },
    publish: () => {
      published += 1;
    },
  });
  const refresh = async () => {
    await engine.refresh(target, MODEL);
    await engine.settled(target);
    return engine.read(target);
  };
  return { engine, target, store, world, prompts, refresh, published: () => published };
}

test('a digest names tools and files, and leaves their input, output and secrets out', () => {
  const secret = `ghp_${'a1B2'.repeat(9)}`;
  const entries = nativeTimeline(
    journal([
      { type: 'command.submitted', commandId: 'c', text: `Fix the parser with ${secret}` },
      {
        type: 'tool.completed',
        commandId: 'c',
        nativeId: 't',
        tool: {
          name: 'shell',
          kind: 'command',
          status: 'completed',
          command: 'cat /private/place/notes.md',
          output: 'the file body',
          paths: ['/private/place/notes.md'],
        },
      },
      { type: 'text.delta', commandId: 'c', nativeId: 'm', text: 'Done.' },
    ]),
  );
  const { prompt, steps } = nextChapterBatch(entries, true)!;
  assert.equal(steps.length, 1);
  assert.match(
    prompt,
    /^1\. Fix the parser.*\n {3}tools: command ×1\n {3}files: notes\.md\n {3}answer: Done\.$/,
  );
  for (const hidden of [secret, '/private/place', 'the file body'])
    assert.ok(!prompt.includes(hidden), hidden);
});

test('a batch holds what fits one call and leaves a cut last step for the next', () => {
  const long = nativeTimeline(
    journal(turns(200).map((body) => ({ ...body, text: `${body.text} ${'word '.repeat(80)}` }))),
  );
  const batch = nextChapterBatch(long, true)!;
  assert.ok(batch.steps.length > 10 && batch.steps.length < 200);
  assert.ok(batch.prompt.length <= MAX_DIGEST_CHARS + batch.steps.length);
  assert.equal(nextChapterBatch(nativeTimeline(journal(turns(3))), false)!.steps.length, 2);
});

test('a reply becomes chapters only when it covers every step in order', () => {
  const steps = nextChapterBatch(nativeTimeline(journal(turns(4))), true)!.steps;
  const reply = (chapters: unknown) => parseChapterReply(JSON.stringify({ chapters }), steps);
  assert.deepEqual(
    parseChapterReply(
      '```json\n{"chapters":[{"first":1,"title":"Set up"},{"first":3,"title":"Ship\\nit"}]}\n```',
      steps,
    ),
    [
      { startSequence: 1, endSequence: 4, title: 'Set up', turns: 2 },
      { startSequence: 5, endSequence: 8, title: 'Ship it', turns: 2 },
    ],
  );
  assert.throws(() => parseChapterReply('Sorry, no.', steps), /is not JSON/);
  assert.throws(() => reply([]), /names no chapters/);
  assert.throws(() => reply([{ first: 2, title: 'late' }]), /skips the first step/);
  assert.throws(() => reply([{ first: 1, title: ' ' }]), /untitled/);
  assert.throws(
    () =>
      reply([
        { first: 1, title: 'a' },
        { first: 9, title: 'b' },
      ]),
    /does not exist/,
  );
  assert.throws(
    () =>
      reply([
        { first: 1, title: 'a' },
        { first: 3, title: 'b' },
        { first: 2, title: 'c' },
      ]),
    /out of order/,
  );
});

test('a refresh titles the session once, then only what is new', async () => {
  const run = engineOver(journal(turns(20, 3)), titleEvery(20));
  const first = await run.refresh();
  assert.equal(first.error, undefined);
  assert.equal(first.running, false);
  assert.deepEqual(first.outline, {
    generation: 'one',
    coveredThrough: 80,
    model: MODEL,
    updatedAt: AT,
    chapters: [{ startSequence: 1, endSequence: 78, title: 'Chapter at 1', turns: 20 }],
  });
  assert.equal(run.published(), 2);

  // The end of the last streamed answer is no new step.
  await run.refresh();
  assert.equal(run.prompts.length, 1);

  run.world.events = journal(turns(23, 3));
  const grown = await run.refresh();
  assert.deepEqual(numbered(run.prompts[1]!), [1, 2, 3]);
  assert.match(run.prompts[1]!, /Request 21/);
  assert.deepEqual(
    grown.outline?.chapters.map((chapter) => chapter.turns),
    [20, 3],
  );

  // A short last chapter is titled again with the turns that follow it.
  run.world.events = journal(turns(25, 3));
  const reopened = await run.refresh();
  assert.deepEqual(
    reopened.outline?.chapters.map((chapter) => chapter.turns),
    [20, 5],
  );
});

test('a turn longer than one read does not stop the titles behind it', async () => {
  const run = engineOver(journal([...turn(1, 4_500), ...turn(2)]), titleEvery(1));
  const { outline, error } = await run.refresh();
  assert.equal(error, undefined);
  assert.equal(outline?.coveredThrough, 4_503);
  assert.match(run.prompts.at(-1)!, /Request 2/);
});

test('a session that started over gets a new outline', async () => {
  const run = engineOver(journal(turns(3)), titleEvery(3));
  await run.refresh();
  run.world.events = journal(turns(2)).map((event) => ({ ...event, generation: 'two' }));
  const { outline } = await run.refresh();
  assert.equal(outline?.generation, 'two');
  assert.deepEqual(
    outline?.chapters.map((chapter) => chapter.turns),
    [2],
  );
});

test('a failed call keeps the titles, pauses longer each time, and a new model ends the pause', async () => {
  const run = engineOver(journal(turns(3)), titleEvery(3));
  const { outline } = await run.refresh();
  run.world.events = journal(turns(6));
  run.world.answer = () => 'no idea';
  const failed = await run.refresh();
  assert.deepEqual(failed.outline, outline);
  assert.match(failed.error!, /is not JSON/);
  assert.equal(Date.parse(failed.retryAt!), start + 10 * MINUTE_MS);
  await assert.rejects(run.engine.refresh(run.target, MODEL), /Chapters are paused/);

  run.world.now += 10 * MINUTE_MS;
  const again = await run.refresh();
  assert.equal(Date.parse(again.retryAt!), run.world.now + 20 * MINUTE_MS);

  await run.engine.setModel(run.target, 'ollama/tiny');
  run.world.answer = titleEvery(3);
  const recovered = await run.refresh();
  assert.equal(recovered.model, 'ollama/tiny');
  assert.equal(recovered.error, undefined);
  assert.equal(recovered.outline?.coveredThrough, 12);
  await run.engine.setModel(run.target, null);
  assert.equal((await run.engine.read(run.target)).model, undefined);
});

test('a running session is refused, and two requests share one refresh', async () => {
  const run = engineOver(journal(turns(2)), titleEvery(2));
  run.world.state = 'running';
  await assert.rejects(run.engine.refresh(run.target, MODEL), /once the turn ends/);
  run.world.state = 'idle';
  await Promise.all([run.engine.refresh(run.target, MODEL), run.engine.refresh(run.target, MODEL)]);
  await run.engine.settled(run.target);
  assert.equal(run.prompts.length, 1);
});

test('outlines are kept per owner and a damaged file counts as none', async () => {
  const directory = path.join(root, 'damaged');
  const store = new OutlineStore(directory);
  const target = { owner: 'alice', executionNodeId: 'local', sessionId: 'one' };
  assert.deepEqual(await store.read(target), { version: 1 });
  await store.write(target, { version: 1, model: MODEL });
  assert.equal((await store.read(target)).model, MODEL);
  assert.equal((await store.read({ ...target, owner: 'mallory' })).model, undefined);
  const [file] = await readdir(directory);
  await writeFile(path.join(directory, file!), '{"version":1,"outline":{"chapters":3}}');
  assert.deepEqual(await store.read(target), { version: 1 });
});
