import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeSessionEvent } from '@farmslot/protocol';
import type { NativeTimelineEntry } from '@farmslot/protocol/client-cache';

import { chatMarkdownHtml } from '../../../utils/markdown.js';
import { workspaceOpenError } from '../native-workspace/workspace-open-error.js';

import { NativePathLinks } from './native-path-links.js';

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
  const requests: string[][] = [];
  const links = new NativePathLinks(
    async (_target, paths) => {
      requests.push(paths);
      if (!online) throw new Error('Not connected');
      return { resolved: paths.map((path) => (exists ? `/workspace/project/${path}` : null)) };
    },
    () => {},
    () => clock,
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

  online = true;
  clock += 5_000;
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

test('a long history is looked up a few requests at a time', async () => {
  let active = 0;
  let peak = 0;
  const links = new NativePathLinks(
    async (_target, paths) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 0));
      active -= 1;
      return { resolved: paths.map(() => null) };
    },
    () => {},
  );
  const timeline = Array.from({ length: 12 }, (_, index) =>
    entry(index, 'assistant', `In /workspace/dir-${index} see \`file-${index}.md\`.`),
  );
  const target = { sessionId: 's', executionNodeId: 'remote' };
  for (const message of timeline) links.targets(target, timeline, message, message.text);
  for (let tick = 0; tick < 20; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(peak <= 2, `peak ${peak}`);
});

test('a relative reference link is looked up and opens the file it resolved to', async () => {
  const text = 'See [the plan][plan].\n\n[plan]: docs/plan.md';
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
