// What an update must not lose or touch: interrupted syncs, missing files, nested repositories,
// another project's content and source-bound projects.
import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';

import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { projectAdd } from './add.js';
import { hashPackDir } from './pack.js';
import { exportProjectPack } from './pack-export.js';
import { markProjectReplacing } from './pack-files.js';
import { applyPackOperation } from './pack-operation.js';
import {
  failsWith,
  git,
  installed,
  type PackFarm,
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
import { updateInstalledPack } from './pack-update.js';
import { PACK_SYNC_BACKUPS } from './project-recovery.js';
import { readState } from './workspace.js';

const NO_SETUP = { noSetup: true };
const sync = (farm: PackFarm) =>
  updateInstalledPack('team', farm.ws, readState(farm.ws)!, farm.progress);
const manifest = (farm: PackFarm) => join(farm.project(), 'project.json');

/** `--no-setup` leaves the content hash empty; record it as a finished install does. */
function stampHash(farm: PackFarm, forgetOrigin = false): void {
  const state = readState(farm.ws)!;
  if (forgetOrigin) delete state.packs.team.origin;
  state.packs.team.hash = hashPackDir(join(farm.ws.root, 'packs', 'team-pack'));
  writeFiles(farm.ws.root, { 'state.json': state });
}

/** `packFiles` with a second project, `web-farm`. */
function twoProjects(productUrl: string): Record<string, string | object> {
  return {
    ...packFiles(productUrl),
    'pack.json': {
      name: 'team',
      projects: ['app', 'web'].map((short) => ({
        dir: `projects/${short}-farm`,
        platform: 'cli',
        slots: 1,
        short,
      })),
      hooks: { sync: 'bash hooks/sync.sh' },
    },
    'projects/web-farm/project.json': { ...PROJECT_JSON, name: 'web-farm', repo_url: productUrl },
    'projects/web-farm/setup/cli.sh': 'echo web\n',
  };
}

test('a deleted file stays deleted wherever a replace was interrupted', async (t) => {
  const { farm, pack } = await installed(t);
  const shipped = join(pack.src, 'projects', 'app-farm');
  const interrupt = () => {
    markProjectReplacing(farm.ws, 'app-farm', ['templates/review.md']);
    rmSync(farm.project(), { recursive: true });
    mkdirSync(farm.project());
  };
  rmSync(template(farm, 'review'));

  // Right after the directory was cleared.
  pack.push({ 'projects/app-farm/templates/worker.md': 'v2\n' });
  interrupt();
  await update(farm);
  assert.equal(readFileSync(template(farm), 'utf-8'), 'v2\n');
  assert.equal(existsSync(template(farm, 'review')), false);

  // Right after the pack's files were copied over it.
  pack.push({ 'projects/app-farm/templates/worker.md': 'v3\n' });
  interrupt();
  cpSync(shipped, farm.project(), { recursive: true });
  assert.equal(existsSync(template(farm, 'review')), true);
  await update(farm);
  assert.equal(readFileSync(template(farm), 'utf-8'), 'v3\n');
  assert.equal(existsSync(template(farm, 'review')), false);
});

test('a deleted required file stays deleted, however the pack spells its path', async (t) => {
  const farm = await packFarm(t);
  const product = farm.remote('product', { 'README.md': 'product\n' });
  const requires = { files: [{ path: 'fixtures/key' }, { path: 'fixtures/pin/' }] };
  const pack = farm.remote('team-pack', {
    ...packFiles(product.url),
    'projects/app-farm/project.json': { ...PROJECT_JSON, repo_url: product.url, requires },
    'projects/app-farm/fixtures/key': 'shipped\n',
    'projects/app-farm/fixtures/pin': 'shipped\n',
  });
  await projectAdd(pack.url, farm.ws, farm.progress, NO_SETUP);
  const files = ['key', 'pin'].map((name) => join(farm.project(), 'fixtures', name));
  assert.deepEqual(files.map(existsSync), [true, true]);
  for (const file of files) rmSync(file);
  pack.push({ 'projects/app-farm/templates/worker.md': 'v2\n' });
  await update(farm);
  assert.equal(readFileSync(template(farm), 'utf-8'), 'v2\n');
  assert.deepEqual(files.map(existsSync), [false, false]);
});

test('an older install keeps its base through a failed update', async (t) => {
  const { farm, pack } = await installed(t);
  rmSync(join(farm.ws.root, 'packs', '.installed'), { recursive: true });
  stampHash(farm, true);
  rmSync(template(farm, 'review'));
  pack.push({ 'hooks/sync.sh': 'exit 1\n', 'projects/app-farm/templates/worker.md': 'v2\n' });
  await assert.rejects(update(farm));
  pack.push({ 'hooks/sync.sh': 'true\n' });
  await update(farm);
  assert.equal(readFileSync(template(farm), 'utf-8'), 'v2\n');
  assert.equal(existsSync(template(farm, 'review')), false);
});

test('a missing project.json asks first, and a missing project is repaired', async (t) => {
  const { farm } = await installed(t);
  assert.equal((await plan(farm, UPDATE)).upToDate, true);
  rmSync(manifest(farm));
  const shown = await plan(farm, UPDATE);
  assert.equal(shown.upToDate, false);
  assert.deepEqual(
    shown.files.map(({ path, change }) => [path, change]),
    [['projects/app-farm/project.json', 'conflict']],
  );
  await assert.rejects(update(farm), failsWith('LOCAL_CONFLICT'));
  await applyPackOperation({ ...shown, overwriteLocal: 'all' }, farm.ws, farm.progress);
  assert.equal(existsSync(manifest(farm)), true);

  stampHash(farm);
  assert.equal(sync(farm).changed, false);
  rmSync(farm.project(), { recursive: true });
  assert.equal((await plan(farm, UPDATE)).upToDate, false);
  assert.equal(sync(farm).changed, true);
  assert.equal(existsSync(template(farm)), true);
  assert.equal(sync(farm).changed, false);
});

test('a replaced project.json is backed up even when part of it is kept', async (t) => {
  const { farm, pack } = await installed(t);
  const backlog = { auto_dispatch: { enabled: true } };
  const shipped = readJson(manifest(farm));
  const mine = JSON.stringify({ ...shipped, default_branch: 'mine', backlog });
  writeFileSync(manifest(farm), mine);
  pack.push({ 'projects/app-farm/project.json': { ...shipped, default_branch: 'theirs' } });
  await update(farm, ['projects/app-farm/project.json']);
  const now = readJson(manifest(farm));
  assert.deepEqual([now.default_branch, now.backlog], ['theirs', backlog]);
  const backups = join(farm.ws.farmslotDir, PACK_SYNC_BACKUPS, 'app-farm');
  const [stamp, ...more] = readdirSync(backups);
  assert.deepEqual(more, []);
  assert.equal(readFileSync(join(backups, stamp, 'project.json'), 'utf-8'), mine);
});

test('a file left in a submodule below the project is not installed', async (t) => {
  const farm = await packFarm(t);
  const product = farm.remote('product', { 'README.md': 'product\n' });
  const tools = farm.remote('tools', { 'run.sh': 'echo run\n' });
  const pack = farm.remote('team-pack', packFiles(product.url));
  const ca = `http.sslCAInfo=${farm.server.env.GIT_SSL_CAINFO}`;
  const path = 'projects/app-farm/tools';
  git(pack.src, '-c', ca, 'submodule', 'add', '-q', '-b', 'main', tools.url, path);
  pack.push({});
  await projectAdd(pack.url, farm.ws, farm.progress, NO_SETUP);
  writeFiles(join(farm.ws.root, 'packs', 'team-pack', path), { 'extra.sh': 'echo mine\n' });
  tools.push({ 'run.sh': 'echo v2\n' });
  await update(farm);
  assert.equal(readFileSync(join(farm.project(), 'tools', 'run.sh'), 'utf-8'), 'echo v2\n');
  assert.equal(existsSync(join(farm.project(), 'tools', 'extra.sh')), false);
});

test('one project of a pack: its own updates only, and no links into the others', async (t) => {
  const farm = await packFarm(t);
  const product = farm.remote('product', { 'README.md': 'product\n' });
  const dir = join(farm.root, 'local-pack');
  writeFiles(dir, twoProjects(product.url));
  const importing = { kind: 'import', source: dir, noSetup: true } as const;
  const setup = join(dir, 'projects/app-farm/setup/cli.sh');
  rmSync(setup);
  symlinkSync('../../web-farm/setup/cli.sh', setup);
  await assert.rejects(
    plan(farm, { ...importing, projects: ['app-farm'] }),
    failsWith('PACK_INVALID'),
  );
  const both = await plan(farm, importing);
  assert.equal(
    both.scripts.find(({ when }) => when === 'app-farm setup')?.files[0].content,
    'echo web\n',
  );

  rmSync(setup);
  writeFileSync(setup, 'echo setup\n');
  const one = await plan(farm, { ...importing, projects: ['app-farm'] });
  await applyPackOperation(one, farm.ws, farm.progress);
  assert.equal(existsSync(farm.project('web-farm')), false);
  assert.equal((await plan(farm, UPDATE)).upToDate, true);
  writeFiles(dir, { 'hooks/sync.sh': 'echo v2\n' });
  assert.equal((await plan(farm, UPDATE)).upToDate, false);
});

test('an export that an import would refuse is not written', async (t) => {
  const { farm } = await installed(t);
  const setup = join(farm.project(), 'setup', 'cli.sh');
  rmSync(setup);
  symlinkSync('../../../hooks/sync.sh', setup);
  const out = join(farm.root, 'out.zip');
  await assert.rejects(
    exportProjectPack('app-farm', farm.ws, { out, wholePack: true }),
    failsWith('EXPORT_REFUSED'),
  );
  assert.equal(existsSync(out), false);
});

test('a token in the installed repo_url stops the update without being printed', async (t) => {
  const { farm, pack } = await installed(t);
  const shipped = readJson(manifest(farm));
  const mine = 'https://u:hunter2@example.test/acme/app.git';
  writeFiles(farm.project(), { 'project.json': { ...shipped, repo_url: mine } });
  pack.push({ 'projects/app-farm/templates/worker.md': 'v2\n' });
  await assert.rejects(
    plan(farm, UPDATE),
    (error: unknown) => failsWith('SOURCE_REFUSED')(error) && !String(error).includes('hunter2'),
  );
  assert.equal(readFileSync(template(farm), 'utf-8'), 'v1\n');

  // When the pack changes it too, the review shows the conflict but not the token.
  const theirs = 'https://example.test/acme/moved.git';
  pack.push({ 'projects/app-farm/project.json': { ...shipped, repo_url: theirs } });
  const [change] = (await plan(farm, UPDATE)).files;
  assert.match(change.diff ?? '', /example\.test\/acme\/app\.git/);
  assert.equal(JSON.stringify(change).includes('hunter2'), false);
});

test('a source-bound project is refused before anything is repaired', async (t) => {
  const { farm, pack } = await installed(t);
  pack.push({ 'projects/app-farm/templates/worker.md': 'v2\n' });
  const sources = currentFarmPaths('gateway').configFiles.sources;
  writeFiles(dirname(sources), { [basename(sources)]: { packs: { 'app-farm': {} } } });
  const stage = join(farm.ws.farmslotDir, PACK_SYNC_BACKUPS, 'app-farm', 'x-preserved');
  writeFiles(stage, { 'templates/worker.md': 'staged\n' });
  await assert.rejects(plan(farm, { kind: 'update', project: 'team' }), failsWith('SOURCE_BOUND'));
  assert.throws(() => sync(farm), failsWith('SOURCE_BOUND'));
  assert.equal(readFileSync(template(farm), 'utf-8'), 'v1\n');
  assert.equal(existsSync(stage), true);
});
