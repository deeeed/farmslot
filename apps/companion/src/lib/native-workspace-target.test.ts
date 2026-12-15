import assert from 'node:assert/strict';
import test from 'node:test';

import {
  nativeFileLocation,
  nativeFileReadParams,
  nativeFileRouteParams,
  nativeFileRouteTarget,
  nativeLinkedFileLocation,
} from './native-workspace-target';

const cwd = '/Users/me/repo';

test('file links resolve to a path in the session folder, with their line', () => {
  assert.deepEqual(nativeFileLocation('src/demo.ts:3', cwd), { path: 'src/demo.ts', line: 3 });
  assert.deepEqual(nativeFileLocation('./src/demo.ts#L12', cwd), { path: 'src/demo.ts', line: 12 });
  assert.deepEqual(nativeFileLocation('/Users/me/repo/notes/plan.md', cwd), {
    path: 'notes/plan.md',
  });
  assert.deepEqual(nativeFileLocation('<src/a b.ts:4:2>', cwd), { path: 'src/a b.ts', line: 4 });
});

test('external POSIX links retain their path and jump to the first line of an anchor', () => {
  assert.deepEqual(nativeFileLocation('/home/operator/notes/x.ts#L10-L20', cwd), {
    path: '/home/operator/notes/x.ts',
    line: 10,
  });
  assert.deepEqual(nativeFileLocation('file:///docs/a%20b.md#L20-L30', cwd), {
    path: '/docs/a b.md',
    line: 20,
  });
  assert.deepEqual(nativeFileLocation('~/docs/board.md#L7', cwd), {
    path: '~/docs/board.md',
    line: 7,
  });
  assert.equal(nativeFileLocation('../x.ts', cwd), null);
  assert.equal(nativeFileLocation('https://example.com/a.ts', cwd), null);
  assert.equal(nativeFileLocation('#heading', cwd), null);
});

test('route params round-trip, including the worker pin', () => {
  const worker = { runId: 'r', contextId: 'c', generation: 'g', leaseId: 'l' };
  const params = nativeFileRouteParams(
    { sessionId: 's', executionNodeId: 'local', cwd, worker },
    { path: 'src/demo.ts', line: 3 },
  );
  assert.deepEqual(nativeFileRouteTarget(params), {
    target: { sessionId: 's', executionNodeId: 'local', worker },
    cwd,
    location: { path: 'src/demo.ts', line: 3 },
  });
  assert.equal(nativeFileRouteTarget({ sessionId: 's', path: 'a.ts' }), null);
  assert.deepEqual(
    nativeFileRouteTarget({ sessionId: 's', executionNodeId: 'n', path: 'a.ts', line: 'x' })
      ?.location,
    { path: 'a.ts' },
  );
});

test('external intent survives the file route and opts in on the workspace read', () => {
  const target = { sessionId: 's', executionNodeId: 'remote' };
  for (const file of ['/docs/board.md', '~/docs/board.md', 'docs/board.md']) {
    const params = nativeFileRouteParams({ ...target, cwd }, { path: file, line: 10 });
    const route = nativeFileRouteTarget(params);
    assert.ok(route);
    assert.equal(route.location.line, 10);
    assert.deepEqual(nativeFileReadParams(route), {
      ...target,
      path: file,
      ...(!file.startsWith('docs/') ? { allowExternal: true } : {}),
    });
  }
});

test('links inside an opened markdown file resolve like message links', () => {
  assert.deepEqual(
    nativeLinkedFileLocation('/Users/me/repo/src/demo.ts:32', 'notes/plan.md', cwd),
    {
      path: 'src/demo.ts',
      line: 32,
    },
  );
  assert.deepEqual(nativeLinkedFileLocation('/docs/x.ts#L3', 'notes/plan.md', cwd), {
    path: '/docs/x.ts',
    line: 3,
  });
  // A relative link resolves against the linking file's folder, and may not leave the session.
  assert.deepEqual(nativeLinkedFileLocation('../src/demo.ts:32', 'notes/plan.md', cwd), {
    path: 'src/demo.ts',
    line: 32,
  });
  assert.deepEqual(nativeLinkedFileLocation('todo.md', 'notes/plan.md', cwd), {
    path: 'notes/todo.md',
  });
  assert.equal(nativeLinkedFileLocation('../../x.ts', 'notes/plan.md', cwd), null);
  assert.deepEqual(nativeLinkedFileLocation('todo.md', '/docs/plan.md', cwd), { path: 'todo.md' });
  assert.equal(nativeLinkedFileLocation('../todo.md', '/docs/plan.md', cwd), null);
  assert.deepEqual(nativeLinkedFileLocation('/docs/x.ts', 'notes/plan.md', undefined), {
    path: '/docs/x.ts',
  });
});
