import assert from 'node:assert/strict';
import test from 'node:test';

import {
  chatAbsoluteDirectories,
  chatPathBaseDirectories,
  chatRelativePathCandidates,
  needsChatPathResolution,
} from './chat-path-links.js';

test('only plain relative paths wait for resolution', () => {
  assert.equal(needsChatPathResolution('02-org-adoption/CONTEXT.md'), true);
  assert.equal(needsChatPathResolution('./notes/in-cwd.md'), true);
  assert.equal(needsChatPathResolution('/Users/me/dev/README.md'), false);
  assert.equal(needsChatPathResolution('~/dev/farmslot/README.md'), false);
  assert.equal(needsChatPathResolution('../sibling/file.md'), false);
});

test('relative candidates come from code spans and link destinations, not absolute paths', () => {
  const markdown = [
    'Read `02-org-adoption/CONTEXT.md`, `notes/in-cwd.md:12` and `/workspace/other/README.md`.',
    'Also [the plan](docs/plan.md), `~/dev/farmslot/AGENTS.md`, `../up/x.md` and',
    '[a site](https://example.com/docs/a.md). `missing/nowhere.md` repeats: `missing/nowhere.md`.',
  ].join('\n');
  assert.deepEqual(chatRelativePathCandidates(markdown), [
    '02-org-adoption/CONTEXT.md',
    'notes/in-cwd.md',
    'missing/nowhere.md',
    'docs/plan.md',
  ]);
});

test('a reference link destination is a candidate too', () => {
  const markdown = [
    'See [the plan][plan], [notes] and [the spec][spec].',
    '',
    '[plan]: docs/plan.md',
    '[notes]: <notes/a b.md>',
    '[spec]:',
    '  docs/spec.md',
  ].join('\n');
  assert.deepEqual(chatRelativePathCandidates(markdown), [
    'docs/plan.md',
    'notes/a b.md',
    'docs/spec.md',
  ]);
  assert.deepEqual(chatRelativePathCandidates('See [spec].\r\n\r\n[spec]:\r\n  docs/spec.md\r\n'), [
    'docs/spec.md',
  ]);
});

test('absolute directories are read from prose, including the folder of a named file', () => {
  const text =
    'Run from /Users/me/dev/acme/notes-repo, or see ' +
    '(/Users/me/dev/acme/notes-repo/02-org-adoption). The log is ' +
    '/tmp/run/output.log:4. Not https://example.com/x or /.';
  assert.deepEqual(chatAbsoluteDirectories(text), [
    '/Users/me/dev/acme/notes-repo',
    '/Users/me/dev/acme/notes-repo/02-org-adoption',
    '/tmp/run/output.log',
    '/tmp/run',
  ]);
});

test('base directories list the current message first, then earlier ones, capped', () => {
  const earlier = 'Context lives in /srv/older and /srv/shared.';
  const current = 'Opened /srv/current/file.ts and /srv/shared again.';
  const named = [earlier, current].map(chatAbsoluteDirectories);
  assert.deepEqual(chatPathBaseDirectories(named), [
    '/srv/current/file.ts',
    '/srv/current',
    '/srv/shared',
    '/srv/older',
  ]);
  assert.deepEqual(chatPathBaseDirectories(named, 2), ['/srv/current/file.ts', '/srv/current']);
});
