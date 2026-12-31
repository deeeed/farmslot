import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { PACK_SYNC_BACKUPS, projectAdd } from './add.js';
import { applyPackOperation, discardPlan } from './pack-operation.js';
import {
  failsWith,
  git,
  installed,
  packFarm,
  packFiles,
  plan,
  PROJECT_JSON,
  readJson,
  template,
  UPDATE,
  update,
  writeFiles,
} from './pack-operation.test-support.js';
import { packStagingRoot } from './pack-stage.js';
import { projectSourceStatus } from './pack-status.js';

test('project add records the commit, and a re-add keeps the settings Command Center wrote', async (t) => {
  const { farm, pack } = await installed(t);
  const first = git(pack.src, 'rev-parse', 'HEAD');
  assert.equal(farm.pack().origin?.installedSha, first);
  assert.equal(farm.pack().origin?.kind, 'git');
  assert.equal(farm.pack().origin?.ref, undefined);
  assert.equal(farm.pack().origin?.autoCheckUpdates, false);

  // Exactly what config.project.autoRecovery.update and config.project.backlog.update write.
  const file = join(farm.project(), 'project.json');
  const settings = {
    auto_recovery: { enabled: true, maxAttempts: 3 },
    backlog: { auto_dispatch: { enabled: true } },
  };
  writeFileSync(file, JSON.stringify({ ...readJson(file), ...settings }, null, 2) + '\n');
  const second = pack.push({ 'projects/app-farm/templates/worker.md': 'v2\n' });
  await projectAdd(pack.url, farm.ws, farm.progress, { noSetup: true });
  const after = readJson(file);
  assert.deepEqual(after.auto_recovery, settings.auto_recovery);
  assert.deepEqual(after.backlog, settings.backlog);
  assert.equal(readFileSync(template(farm), 'utf-8'), 'v2\n');
  assert.equal(farm.pack().origin?.installedSha, second);
});

test('apply installs the reviewed commit even after the branch moves', async (t) => {
  const { farm, pack } = await installed(t);
  const from = git(pack.src, 'rev-parse', 'HEAD');
  const reviewed = pack.push({
    'projects/app-farm/templates/worker.md': 'reviewed\n',
    'hooks/sync.sh': 'echo v2\n',
  });
  const shown = await plan(farm, UPDATE);
  assert.deepEqual(shown.commits, [
    { path: '.', url: pack.url.replace(/\.git$/, ''), from, to: reviewed, commits: 1 },
  ]);
  assert.deepEqual(
    shown.scripts
      .filter(({ changed }) => changed)
      .map(({ when, files }) => [when, files[0].content]),
    [['sync', 'echo v2\n']],
  );
  assert.deepEqual(
    shown.files.map(({ path, change }) => [path, change]),
    [['projects/app-farm/templates/worker.md', 'edit']],
  );
  assert.match(shown.files[0].diff ?? '', /-v1\n\+reviewed/);
  assert.equal(readFileSync(template(farm), 'utf-8'), 'v1\n');

  pack.push({ 'projects/app-farm/templates/worker.md': 'unreviewed\n' });
  const requests = farm.server.requests().length;
  await applyPackOperation(shown, farm.ws, farm.progress);
  assert.equal(readFileSync(template(farm), 'utf-8'), 'reviewed\n');
  assert.equal(farm.pack().origin?.installedSha, reviewed);
  assert.equal(git(join(farm.ws.root, 'packs', 'team-pack'), 'rev-parse', 'HEAD'), reviewed);
  assert.equal(farm.server.requests().length, requests, 'apply asked the remote');
  // The plan is spent, and leaves nothing in staging.
  await assert.rejects(applyPackOperation(shown, farm.ws, farm.progress), failsWith('PLAN_STALE'));
  assert.deepEqual(readdirSync(packStagingRoot()), []);
});

test('apply refuses a plan the local files no longer match', async (t) => {
  const { farm, pack } = await installed(t);
  pack.push({ 'projects/app-farm/templates/worker.md': 'theirs\n' });
  const stale = await plan(farm, UPDATE);
  writeFileSync(template(farm), 'mine\n');
  await assert.rejects(applyPackOperation(stale, farm.ws, farm.progress), failsWith('PLAN_STALE'));
  assert.equal(readFileSync(template(farm), 'utf-8'), 'mine\n');
});

test('a conflict needs its exact path, waits for active runs, and is backed up', async (t) => {
  const { farm, pack } = await installed(t);
  pack.push({ 'projects/app-farm/templates/worker.md': 'theirs\n' });
  writeFileSync(template(farm), 'mine\n');
  await assert.rejects(update(farm), failsWith('LOCAL_CONFLICT'));
  // Only the exact path consents.
  await assert.rejects(update(farm, ['projects/app-farm/templates']), failsWith('LOCAL_CONFLICT'));
  assert.equal(readFileSync(template(farm), 'utf-8'), 'mine\n');

  const path = 'projects/app-farm/templates/worker.md';
  const runs = join(farm.ws.farmslotDir, '.runs');
  writeFiles(runs, { 'r1.json': { id: 'r1', project: 'app-farm', status: 'monitoring' } });
  await assert.rejects(
    update(farm, [path]),
    (error: unknown) => failsWith('PROJECT_BUSY')(error) && /r1/.test(String(error)),
  );
  writeFiles(runs, { 'r1.json': { id: 'r1', project: 'app-farm', status: 'done' } });

  await update(farm, [path]);
  assert.equal(readFileSync(template(farm), 'utf-8'), 'theirs\n');
  const backups = join(farm.ws.farmslotDir, PACK_SYNC_BACKUPS, 'app-farm');
  const [stamp] = readdirSync(backups);
  assert.equal(readFileSync(join(backups, stamp, 'templates', 'worker.md'), 'utf-8'), 'mine\n');
});

test('an update keeps added, deleted, linked and ignored local files and drops retired pack files', async (t) => {
  const { farm, pack } = await installed(t);
  const project = farm.project();
  writeFiles(project, { 'notes.md': 'mine\n', 'fixtures/.env': 'TOKEN=real\n' });
  symlinkSync('templates/worker.md', join(project, 'link.md'));
  rmSync(template(farm, 'review'));
  rmSync(join(pack.src, 'hooks', 'sync.sh'));
  writeFiles(pack.src, {
    'pack.json': { ...readJson<object>(join(pack.src, 'pack.json')), hooks: undefined },
  });
  pack.push({
    'projects/app-farm/templates/new.md': 'new\n',
    'projects/app-farm/templates/worker.md': 'v2\n',
  });
  await update(farm);
  assert.equal(readFileSync(join(project, 'notes.md'), 'utf-8'), 'mine\n');
  assert.equal(readFileSync(join(project, 'fixtures', '.env'), 'utf-8'), 'TOKEN=real\n');
  assert.equal(readFileSync(join(project, 'link.md'), 'utf-8'), 'v2\n');
  assert.equal(existsSync(template(farm, 'review')), false);
  assert.equal(readFileSync(template(farm, 'new'), 'utf-8'), 'new\n');
  // notes.md, link.md and the deleted template; the ignored secret is not an edit.
  assert.equal(projectSourceStatus(farm.ws, 'app-farm')[0].localEdits, 3);
});

test('a file the pack stops shipping is removed from the project', async (t) => {
  const { farm, pack } = await installed(t);
  rmSync(join(pack.src, 'projects/app-farm/templates/review.md'));
  pack.push({});
  await update(farm);
  assert.equal(existsSync(template(farm, 'review')), false);
});

test('import refuses a directory nobody registered until it is claimed, and a claim adds no slots', async (t) => {
  const farm = await packFarm(t);
  const product = farm.remote('product', { 'README.md': 'product\n' });
  const pack = farm.remote('team-pack', packFiles(product.url));
  writeFiles(farm.project(), {
    'project.json': { ...PROJECT_JSON, repo_url: product.url },
    'local.md': 'mine\n',
  });
  const taken = await plan(farm, { kind: 'import', source: pack.url, noSetup: true });
  assert.match(taken.blockers.join(), /--claim app-farm/);
  await assert.rejects(applyPackOperation(taken, farm.ws, farm.progress), failsWith('NAME_TAKEN'));
  discardPlan(taken.operationId);
  assert.equal(projectSourceStatus(farm.ws)[0].kind, 'unmanaged');

  const claim = await plan(farm, { kind: 'import', source: pack.url, claim: 'app-farm' });
  assert.deepEqual(claim.blockers, []);
  // No base: a file only the farm has could be an edit or a retired pack file, so it asks.
  assert.deepEqual(
    claim.files.filter(({ change }) => change === 'conflict').map(({ path }) => path),
    ['projects/app-farm/local.md'],
  );
  await applyPackOperation({ ...claim, overwriteLocal: 'all' }, farm.ws, farm.progress);
  assert.equal(projectSourceStatus(farm.ws)[0].kind, 'installed');
  assert.deepEqual(farm.pool().slots, []);
});
