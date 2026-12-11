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
