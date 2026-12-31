import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { PACK_SYNC_BACKUPS, projectAdd } from './add.js';
import { applyPackOperation, discardPlan, savePackPreferences } from './pack-operation.js';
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
  // `project add` predates the choices: the pack keeps running its own updater.
  assert.equal(farm.pack().preferences, undefined);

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
  const taken = await plan(farm, { kind: 'import', source: pack.url });
  assert.match(taken.blockers.join(), /projects\/app-farm exists and no pack owns it/);
  assert.deepEqual(taken.claimable, ['app-farm']);
  await assert.rejects(applyPackOperation(taken, farm.ws, farm.progress), failsWith('NAME_TAKEN'));
  discardPlan(taken.operationId);
  assert.equal(projectSourceStatus(farm.ws)[0].kind, 'unmanaged');

  const claim = await plan(farm, { kind: 'import', source: pack.url, claim: 'app-farm' });
  assert.deepEqual(claim.blockers, []);
  // No base: a missing file may be a deletion, and an extra one an edit, so each asks.
  const changes = new Map(claim.files.map(({ path, change }) => [path, change]));
  assert.equal(changes.get('projects/app-farm/local.md'), 'conflict');
  assert.equal(changes.get('projects/app-farm/setup/cli.sh'), 'conflict');
  await applyPackOperation({ ...claim, overwriteLocal: 'all' }, farm.ws, farm.progress);
  assert.equal(projectSourceStatus(farm.ws)[0].kind, 'installed');
  assert.deepEqual(farm.pool().slots, []);
  assert.deepEqual(farm.pack().preferences, { allowAutoUpdateHook: false });
});

test("a new import keeps the pack's own updater off until it is allowed", async (t) => {
  const farm = await packFarm(t);
  const product = farm.remote('product', { 'README.md': 'product\n' });
  const files = packFiles(product.url);
  const manifest = { ...(files['pack.json'] as object), hooks: { auto_update: 'echo updated' } };
  const pack = farm.remote('team-pack', { ...files, 'pack.json': manifest });
  const request = { kind: 'import', source: pack.url } as const;
  const shown = await plan(farm, request);
  assert.equal(shown.autoUpdateHook, true);
  await applyPackOperation({ ...shown, noSetup: true }, farm.ws, farm.progress);
  assert.deepEqual(farm.pack().preferences, { allowAutoUpdateHook: false });

  await savePackPreferences('app-farm', { allowAutoUpdateHook: true }, farm.ws);
  await savePackPreferences('app-farm', { autoCheckUpdates: false }, farm.ws);
  const chosen = { allowAutoUpdateHook: true, autoCheckUpdates: false };
  assert.deepEqual(farm.pack().preferences, chosen);
  // Neither an update nor importing the same source again resets a choice.
  pack.push({ 'projects/app-farm/templates/worker.md': 'v2\n' });
  await update(farm);
  assert.deepEqual(farm.pack().preferences, chosen);
  const again = await plan(farm, request);
  await applyPackOperation(
    { ...again, noSetup: true, preferences: { autoCheckUpdates: true } },
    farm.ws,
    farm.progress,
  );
  assert.deepEqual(farm.pack().preferences, { ...chosen, autoCheckUpdates: true });
  assert.deepEqual(projectSourceStatus(farm.ws)[0].preferences, farm.pack().preferences);
});

test('a source whose pack changed its name cannot be installed beside the old pack', async (t) => {
  const { farm, pack } = await installed(t);
  const { 'pack.json': manifest, ...files } = packFiles('https://example.test/acme/product.git');
  const renamed = Object.fromEntries(
    Object.entries(files).map(([rel, content]) => [rel.replace('app-farm', 'crew-farm'), content]),
  );
  pack.push({
    ...renamed,
    'projects/crew-farm/project.json': { ...PROJECT_JSON, name: 'crew-farm', repo_url: '' },
    'pack.json': {
      ...(manifest as object),
      name: 'crew',
      projects: [{ dir: 'projects/crew-farm', platform: 'cli', slots: 1, short: 'crew' }],
    },
  });
  const shown = await plan(farm, { kind: 'import', source: pack.url });
  assert.match(shown.blockers.join(), /installed as pack 'team' and now calls itself 'crew'/);
  await assert.rejects(
    applyPackOperation({ ...shown, noSetup: true }, farm.ws, farm.progress),
    failsWith('NAME_TAKEN'),
  );
});

test('a pack installed before the choice existed keeps its updater through an import', async (t) => {
  const { farm, pack } = await installed(t);
  pack.push({ 'projects/app-farm/templates/worker.md': 'v2\n' });
  const again = await plan(farm, { kind: 'import', source: pack.url });
  await applyPackOperation({ ...again, noSetup: true }, farm.ws, farm.progress);
  assert.notEqual(farm.pack().preferences?.allowAutoUpdateHook, false);
});

test('files a plan never showed are not installed, and those in the way are stashed', async (t) => {
  const { farm, pack } = await installed(t);
  const clone = join(farm.ws.root, 'packs', 'team-pack');
  // Left in the clone by hand: one inside the project, one where the pack will put a file.
  writeFiles(clone, {
    'projects/app-farm/setup/extra.sh': 'echo mine\n',
    'tools/notes.md': 'mine\n',
  });
  pack.push({ tools: 'now a file\n', 'projects/app-farm/templates/worker.md': 'v2\n' });
  await update(farm);
  assert.equal(existsSync(join(farm.project(), 'setup', 'extra.sh')), false);
  assert.ok(farm.infos.some((line) => /left out 1 untracked/.test(line)));
  assert.equal(readFileSync(join(clone, 'tools'), 'utf-8'), 'now a file\n');
  assert.equal(git(clone, 'show', 'stash@{0}^3:tools/notes.md'), 'mine');
});

test('a directory pack that changes only a hook is an update, and an unchanged one is not', async (t) => {
  const farm = await packFarm(t);
  const product = farm.remote('product', { 'README.md': 'product\n' });
  const dir = join(farm.root, 'local-pack');
  writeFiles(dir, packFiles(product.url));
  await projectAdd(dir, farm.ws, farm.progress, { noSetup: true });
  assert.equal((await plan(farm, UPDATE)).upToDate, true);
  writeFiles(dir, { 'hooks/sync.sh': 'echo v2\n' });
  const changed = await plan(farm, UPDATE);
  assert.equal(changed.upToDate, false);
  assert.deepEqual(changed.files, []);
  await applyPackOperation(changed, farm.ws, farm.progress);
  assert.equal((await plan(farm, UPDATE)).upToDate, true);
});

test('links that leave the projects and product URLs with a token are refused', async (t) => {
  const farm = await packFarm(t);
  const files = packFiles('https://example.test/acme/app.git');
  const add = (name: string) =>
    projectAdd(join(farm.root, name), farm.ws, farm.progress, { noSetup: true });
  writeFiles(join(farm.root, 'linked'), files);
  const setup = join(farm.root, 'linked', 'projects/app-farm/setup/cli.sh');
  rmSync(setup);
  symlinkSync('../../../hooks/sync.sh', setup);
  await assert.rejects(add('linked'), failsWith('PACK_INVALID'));
  writeFiles(join(farm.root, 'token'), packFiles('https://u:hunter2@example.test/acme/app.git'));
  await assert.rejects(
    add('token'),
    (error: unknown) => failsWith('SOURCE_REFUSED')(error) && !String(error).includes('hunter2'),
  );
  assert.equal(existsSync(farm.project()), false);

  // A link inside the project is followed, so the review shows the script that will run.
  rmSync(setup);
  writeFiles(join(farm.root, 'linked'), { 'projects/app-farm/lib/real.sh': 'echo real\n' });
  symlinkSync('../lib/real.sh', setup);
  const shown = await plan(farm, { kind: 'import', source: join(farm.root, 'linked') });
  const script = shown.scripts.find(({ when }) => when === 'app-farm setup');
  assert.equal(script?.files[0].content, 'echo real\n');
});

test('a setting saved while another project installs is kept', async (t) => {
  const farm = await packFarm(t);
  const product = farm.remote('product', { 'README.md': 'product\n' });
  const files = packFiles(product.url);
  const other = { ...PROJECT_JSON, name: 'web-farm', repo_url: product.url };
  const pack = farm.remote('team-pack', {
    ...files,
    'pack.json': {
      name: 'team',
      projects: ['app', 'web'].map((short) => ({
        dir: `projects/${short}-farm`,
        platform: 'cli',
        slots: 1,
        short,
      })),
    },
    'projects/web-farm/project.json': other,
    'projects/web-farm/setup/cli.sh': 'true\n',
  });
  await projectAdd(pack.url, farm.ws, farm.progress, { noSetup: true });
  pack.push({ 'projects/web-farm/project.json': { ...other, default_branch: 'next' } });
  const file = join(farm.project('web-farm'), 'project.json');
  await projectAdd(
    pack.url,
    farm.ws,
    {
      ...farm.progress,
      step: ({ label }) => {
        // Command Center saves the second project's backlog while the first is being installed.
        if (label === 'project app-farm registered')
          writeFiles(farm.project('web-farm'), {
            'project.json': {
              ...readJson<object>(file),
              backlog: { auto_dispatch: { enabled: true } },
            },
          });
      },
    },
    { noSetup: true },
  );
  const saved = readJson(file);
  assert.deepEqual(saved.backlog, { auto_dispatch: { enabled: true } });
  assert.equal(saved.default_branch, 'next');
});
