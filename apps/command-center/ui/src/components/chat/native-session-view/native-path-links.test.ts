import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeSessionEvent } from '@farmslot/protocol';
import type { NativeTimelineEntry } from '@farmslot/protocol/client-cache';

import { chatMarkdownHtml } from '../../../utils/markdown.js';
import { workspaceOpenError } from '../native-workspace/workspace-open-error.js';

import { NativePathLinks, pathLinkTarget } from './native-path-links.js';

const MESSAGE = [
  'Read `notes/in-cwd.md`, `02-org-adoption/CONTEXT.md`, `missing/nowhere.md`',
  'and `/workspace/other/README.md`.',
].join(' ');

function entry(key: number, kind: NativeTimelineEntry['kind'], text: string): NativeTimelineEntry {
  const event: NativeSessionEvent = {
    sessionId: 'session',
    generation: 'g',
    sequence: key,
    at: '',
    type: 'turn.completed',
  };
  return { key, kind, text, event };
}

test('relative paths link only to the file they resolved to; absolute paths always link', () => {
  const targets = new Map([
    ['notes/in-cwd.md', '/workspace/project/notes/in-cwd.md'],
    ['02-org-adoption/CONTEXT.md', '/workspace/other/02-org-adoption/CONTEXT.md'],
  ]);
  const html = chatMarkdownHtml(MESSAGE, { fileLinks: true, pathTargets: targets });
  assert.match(html, /data-file-path="\/workspace\/project\/notes\/in-cwd.md"/);
  assert.match(html, /data-file-path="\/workspace\/other\/02-org-adoption\/CONTEXT.md"/);
  assert.match(html, /data-file-path="\/workspace\/other\/README.md"/);
  assert.doesNotMatch(html, /data-file-path="[^"]*nowhere/);
  assert.match(html, /<code>missing\/nowhere.md<\/code>/);

  const before = chatMarkdownHtml(MESSAGE, { fileLinks: true, pathTargets: new Map() });
  assert.doesNotMatch(before, /data-file-path="[^"]*in-cwd/, 'no link before the node answers');
  assert.match(before, /data-file-path="\/workspace\/other\/README.md"/);
});

test('paths are checked once, in one request, under directories named nearby', async () => {
  const requests: Record<string, unknown>[] = [];
  let changed = 0;
  const links = new NativePathLinks(
    async (target, paths, baseDirs) => {
      requests.push({ ...target, paths, baseDirs });
      return {
        resolved: paths.map((path) =>
          path === '02-org-adoption/CONTEXT.md' ? `/workspace/other/${path}` : null,
        ),
      };
    },
    () => changed++,
  );
  const target = { sessionId: 'session', executionNodeId: 'workstation-a' };
  const timeline = [
    entry(1, 'user', 'Notes are in /workspace/other and /workspace/old/plan.md.'),
    entry(2, 'tool', 'ran /workspace/tool-output'),
    entry(3, 'assistant', MESSAGE),
  ];
  const message = timeline[2]!;
  assert.equal(links.targets(target, timeline, message, MESSAGE).size, 0);
  links.targets(target, timeline, message, MESSAGE);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], {
    sessionId: 'session',
    executionNodeId: 'workstation-a',
    paths: ['notes/in-cwd.md', '02-org-adoption/CONTEXT.md', 'missing/nowhere.md'],
    baseDirs: [
      '/workspace/other/README.md',
      '/workspace/other',
      '/workspace/old/plan.md',
      '/workspace/old',
    ],
  });
  assert.equal(changed, 1);
  assert.deepEqual(
    [...links.targets(target, timeline, message, MESSAGE)],
    [['02-org-adoption/CONTEXT.md', '/workspace/other/02-org-adoption/CONTEXT.md']],
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(requests.length, 1, 'answers are kept');
  assert.strictEqual(
    links.targets(target, timeline, message, MESSAGE),
    links.targets(target, timeline, message, MESSAGE),
    'an unchanged message gets the same map, so it is not rendered again',
  );
});

test('a node that cannot check paths leaves them as plain text', async () => {
  let changed = 0;
  const links = new NativePathLinks(
    () => Promise.reject(Object.assign(new Error('Unknown method'), { code: 'METHOD_NOT_FOUND' })),
    () => changed++,
    Date.now,
    () => {},
  );
  const message = entry(1, 'assistant', MESSAGE);
  links.targets({ sessionId: 's', executionNodeId: 'local' }, [message], message, MESSAGE);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(changed, 0);
  assert.equal(
    links.targets({ sessionId: 's', executionNodeId: 'local' }, [message], message, MESSAGE).size,
    0,
  );
});

test('a failed lookup or a miss is asked again later, and a new approval mode asks again', async () => {
  let clock = 0;
  let online = false;
  let exists = false;
  let renders = 0;
  const retries: Array<{ run: () => void; ms: number }> = [];
  const requests: string[][] = [];
  const links = new NativePathLinks(
    async (_target, paths) => {
      requests.push(paths);
      if (!online) throw new Error('Not connected');
      return { resolved: paths.map((path) => (exists ? `/workspace/project/${path}` : null)) };
    },
    () => renders++,
    () => clock,
    (run, ms) => retries.push({ run, ms }),
  );
  const text = 'See `notes/plan.md`.';
  const message = entry(1, 'assistant', text);
  const target = { sessionId: 's', executionNodeId: 'remote', approvalMode: 'ask' };
  const ask = (at = target) => links.targets(at, [message], message, text);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  ask();
  await settle();
  assert.equal(requests.length, 1);
  ask();
  await settle();
  assert.equal(requests.length, 1, 'a failure is not retried on every render');
  assert.deepEqual(
    retries.map(({ ms }) => ms),
    [5_000],
    'a failure schedules one render for when it is due',
  );

  online = true;
  clock += 5_000;
  retries[0]!.run();
  assert.equal(renders, 1, 'an idle view renders again once the retry is due');
  ask();
  await settle();
  assert.equal(requests.length, 2, 'a failed request is retried after reconnecting');
  assert.equal(ask().size, 0);

  exists = true;
  ask();
  await settle();
  assert.equal(requests.length, 2, 'a miss is kept for a while');
  clock += 30_000;
  ask();
  await settle();
  assert.equal(requests.length, 3, 'a miss is asked again later');
  assert.equal(ask().get('notes/plan.md'), '/workspace/project/notes/plan.md');

  ask({ ...target, approvalMode: 'bypass' });
  await settle();
  assert.equal(requests.length, 4, 'a new approval mode is asked again');
});

test('an answer recomputes only the messages of its own lookup group', async () => {
  const held: Array<() => void> = [];
  const links = new NativePathLinks(
    (_target, paths) =>
      new Promise((resolve) =>
        held.push(() => resolve({ resolved: paths.map((path) => `/workspace/project/${path}`) })),
      ),
    () => {},
  );
  const target = { sessionId: 's', executionNodeId: 'remote' };
  const first = entry(1, 'assistant', 'In /workspace/one see `notes/a.md`.');
  const second = entry(2, 'user', 'Thanks.');
  const third = entry(3, 'assistant', 'In /workspace/two see `notes/b.md`.');
  const fourth = entry(4, 'user', 'Thanks.');
  const fifth = entry(5, 'user', 'Thanks.');
  const timeline = [first, second, third, fourth, fifth];
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const at = (message: NativeTimelineEntry) =>
    links.targets(target, timeline, message, message.text);

  at(first);
  const before = at(third);
  await settle();
  assert.equal(held.length, 2, 'the two messages name different directories');
  held[0]!();
  await settle();
  // Count per-path lookups: a recomputed message reads each of its paths again.
  const known: Map<string, unknown> = Reflect.get(links, 'known');
  const get = known.get.bind(known);
  let lookups = 0;
  known.get = (key) => {
    lookups += 1;
    return get(key);
  };
  assert.equal(at(third), before);
  assert.equal(lookups, 0, "the other group's message is not recomputed");
  assert.equal(at(first).get('notes/a.md'), '/workspace/project/notes/a.md');
  assert.equal(lookups, 1, 'the answered message is');
});

test('failures at different times each get a retry render', async () => {
  let clock = 0;
  let online = false;
  const retries: Array<{ run: () => void; ms: number }> = [];
  const requests: string[][] = [];
  const links = new NativePathLinks(
    async (_target, paths) => {
      requests.push(paths);
      if (!online) throw new Error('Not connected');
      return { resolved: paths.map((path) => `/workspace/project/${path}`) };
    },
    () => {},
    () => clock,
    (run, ms) => retries.push({ run, ms }),
  );
  const target = { sessionId: 's', executionNodeId: 'remote' };
  const first = entry(1, 'assistant', 'See `notes/a.md`.');
  const second = entry(2, 'assistant', 'See `notes/b.md`.');
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  links.targets(target, [first], first, first.text);
  await settle();
  clock = 4_000;
  links.targets(target, [first, second], second, second.text);
  await settle();
  assert.equal(retries.length, 2, 'the later failure schedules its own render');

  online = true;
  clock = 5_000;
  retries[0]!.run();
  links.targets(target, [first, second], first, first.text);
  links.targets(target, [first, second], second, second.text);
  await settle();
  assert.deepEqual(requests.slice(2), [['notes/a.md']], 'only the first failure is due');

  clock = 9_000;
  retries[1]!.run();
  const linked = links.targets(target, [first, second], second, second.text);
  await settle();
  assert.deepEqual(requests.slice(3), [['notes/b.md']], 'the second failure is retried too');
  assert.equal(linked.size, 0);
  assert.equal(
    links.targets(target, [first, second], second, second.text).get('notes/b.md'),
    '/workspace/project/notes/b.md',
  );
});

test('a long history is looked up two requests at a time, across renders', async () => {
  const held: Array<{ paths: string[]; answer: () => void }> = [];
  let active = 0;
  let peak = 0;
  const asked: string[] = [];
  const answered: string[] = [];
  const links = new NativePathLinks(
    (_target, paths) => {
      active += 1;
      peak = Math.max(peak, active);
      asked.push(...paths);
      return new Promise((resolve) =>
        held.push({
          paths,
          answer: () => {
            active -= 1;
            answered.push(...paths);
            resolve({ resolved: paths.map(() => null) });
          },
        }),
      );
    },
    () => {},
  );
  const timeline = Array.from({ length: 12 }, (_, index) =>
    entry(index, 'assistant', `In /workspace/dir-${index} see \`notes/file-${index}.md\`.`),
  );
  const target = { sessionId: 's', executionNodeId: 'remote' };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  for (const message of timeline) links.targets(target, timeline, message, message.text);
  await settle();
  assert.equal(held.length, 2, 'two requests start');

  // A timeline update renders again while both are held: its lookup waits in the same queue.
  const later = entry(12, 'assistant', 'In /workspace/dir-12 see `notes/file-12.md`.');
  const grown = [...timeline, later];
  for (const message of grown) links.targets(target, grown, message, message.text);
  await settle();
  assert.equal(active, 2, 'a second render does not start more requests');

  for (let next = 0; next < held.length; next += 1) {
    held[next]!.answer();
    await settle();
    assert.ok(active <= 2, `active ${active}`);
  }
  const expected = Array.from({ length: 13 }, (_, index) => `notes/file-${index}.md`);
  assert.deepEqual([...asked].sort(), [...expected].sort(), 'every path is asked once');
  assert.deepEqual([...answered].sort(), [...expected].sort(), 'every lookup completes');
  assert.equal(active, 0);
  assert.equal(peak, 2);
});

test('the lookup target carries the confirmed session approval mode', () => {
  const session = { id: 's', executionNodeId: 'remote', approvalMode: 'bypass' as const };
  assert.deepEqual(pathLinkTarget(session, undefined), {
    sessionId: 's',
    executionNodeId: 'remote',
    worker: undefined,
    approvalMode: 'bypass',
  });
});

test('a relative reference link is looked up and opens the file it resolved to', async () => {
  const text =
    'See [the plan][plan] and [the spec][spec].\n\n[plan]: docs/plan.md\n[spec]:\n  docs/spec.md';
  const links = new NativePathLinks(
    async (_target, paths) => ({ resolved: paths.map((path) => `/workspace/project/${path}`) }),
    () => {},
  );
  const message = entry(1, 'assistant', text);
  const target = { sessionId: 's', executionNodeId: 'local' };
  links.targets(target, [message], message, text);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const pathTargets = links.targets(target, [message], message, text);
  const html = chatMarkdownHtml(text, { fileLinks: true, pathTargets });
  assert.match(html, /data-file-path="\/workspace\/project\/docs\/plan.md"/);
  assert.match(html, /data-file-path="\/workspace\/project\/docs\/spec.md"/);
});

test('a file that cannot open is named in a short message', () => {
  const missing = Object.assign(new Error("ENOENT: no such file, lstat '/x'"), {
    code: 'NOT_FOUND',
  });
  assert.equal(workspaceOpenError('docs/a.md', missing), 'docs/a.md was not found.');
  assert.equal(
    workspaceOpenError('docs/a.md', new Error('Access denied\n  at stack')),
    'Could not open docs/a.md: Access denied',
  );
});
