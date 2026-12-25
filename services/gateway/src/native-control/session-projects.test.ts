import assert from 'node:assert/strict';
import { test } from 'node:test';

import { indexSessionProjects, resolveSessionProject } from './session-projects.js';

const project = (name: string, repoUrl: string, repo = '') => ({ name, repoUrl, ci: { repo } });
const index = indexSessionProjects(
  [
    project('app-farm', 'git@github.com:Acme/App.git', 'acme/app'),
    project('site', 'https://github.com/acme/site.git'),
    project('twin-a', 'https://github.com/acme/twin'),
    project('twin-b', '', 'acme/twin'),
    project('bare', ''),
  ],
  [{ executionNodeId: 'local', cwd: '/slots/app-1', slotId: 'app-1', project: 'app-farm' }],
);
const app = { id: 'app-farm', label: 'app', repo: 'acme/app' };

test('a worktree outside the pool gets the project whose repository it tracks', () => {
  const resolve = (repo: string) =>
    resolveSessionProject({ cwd: '/work/tree', workLinks: { repo } }, index);
  assert.deepEqual(resolve('ACME/app'), app);
  assert.equal(resolve('acme/site')?.repo, 'acme/site');
  assert.equal(resolve('acme/twin'), undefined, 'two projects claim it, so neither is guessed');
  assert.equal(resolve('acme/other'), undefined);
  assert.equal(resolveSessionProject({ cwd: '/work/tree' }, index), undefined);
});

test('the very folder of a slot on its own node names the slot', () => {
  const at = (cwd: string, executionNodeId?: string) =>
    resolveSessionProject({ cwd, executionNodeId, workLinks: { repo: 'acme/site' } }, index);
  assert.deepEqual(at('/slots/app-1/'), { ...app, slotId: 'app-1' });
  assert.equal(at('/slots/app-1', 'other-node')?.slotId, undefined);
  assert.equal(at('/slots/app-1/src')?.slotId, undefined);
});

test('a folder two slots share names neither of them', () => {
  const slot = { executionNodeId: 'local', cwd: '/slots/one', project: 'app-farm' };
  const shared = indexSessionProjects(
    [project('app-farm', 'https://github.com/acme/app')],
    [
      { ...slot, slotId: 'app-1' },
      { ...slot, slotId: 'app-2' },
    ],
  );
  const row = { cwd: '/slots/one', workLinks: { repo: 'acme/app' } };
  assert.deepEqual(resolveSessionProject(row, shared), app);
});

test('an explicitly linked project wins over the repository, if it is configured', () => {
  const linked = (name: string) =>
    resolveSessionProject({ workLinks: { project: name, repo: 'acme/site' } }, index)?.id;
  assert.equal(linked('app-farm'), 'app-farm');
  assert.equal(linked('gone'), 'site');
});
