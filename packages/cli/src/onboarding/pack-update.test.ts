import assert from 'node:assert/strict';
import {
  existsSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';

import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { projectAdd } from './add.js';
import { exportProjectPack } from './pack-export.js';
import { markProjectReplacing } from './pack-files.js';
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
import { checkPackUpdates, packVersionChecks, projectSourceStatus } from './pack-status.js';
import { updateInstalledPack } from './pack-update.js';
import { readState } from './workspace.js';

test('farmslot update keeps operator settings and edits, and holds only a real conflict', async (t) => {
  const { farm, pack } = await installed(t);
  const sync = () => updateInstalledPack('team', farm.ws, readState(farm.ws)!, farm.progress);
  const file = join(farm.project(), 'project.json');
  writeFileSync(file, JSON.stringify({ ...readJson(file), auto_recovery: { enabled: true } }));
  writeFileSync(template(farm), 'mine\n');
  const poolBefore = JSON.stringify(farm.pool());
  pack.push({ 'projects/app-farm/templates/review.md': 'v2\n' });
  assert.equal(sync().changed, true);
  assert.equal(readFileSync(template(farm), 'utf-8'), 'mine\n');
  assert.equal(readFileSync(template(farm, 'review'), 'utf-8'), 'v2\n');
  assert.deepEqual(readJson(file).auto_recovery, { enabled: true });

  pack.push({ 'projects/app-farm/templates/worker.md': 'theirs\n' });
  const before = farm.pack();
  assert.throws(sync, failsWith('LOCAL_CONFLICT'));
  assert.equal(readFileSync(template(farm), 'utf-8'), 'mine\n');
  assert.deepEqual(farm.pack(), before);
  assert.equal(JSON.stringify(farm.pool()), poolBefore);
});

test('files a sync was interrupted before copying are restored, not taken as deletions', async (t) => {
  const { farm, pack } = await installed(t);
  pack.push({ 'projects/app-farm/templates/worker.md': 'v2\n' });
  // The state a kill between the delete and the copy leaves.
  markProjectReplacing(farm.ws, 'app-farm', []);
  rmSync(join(farm.project(), 'templates'), { recursive: true });
  await update(farm);
  assert.equal(readFileSync(template(farm), 'utf-8'), 'v2\n');
  assert.equal(readFileSync(template(farm, 'review'), 'utf-8'), 'v1\n');
  rmSync(template(farm, 'review'));
  // Interrupted again, with a deletion that was the operator's: it is recorded, so it stays.
  markProjectReplacing(farm.ws, 'app-farm', ['templates/review.md']);
  rmSync(template(farm));
  pack.push({ 'projects/app-farm/templates/worker.md': 'v3\n' });
  await update(farm);
  assert.equal(readFileSync(template(farm), 'utf-8'), 'v3\n');
  assert.equal(existsSync(template(farm, 'review')), false);

  // A project directory that is gone is built again, not taken as every file deleted.
  rmSync(farm.project(), { recursive: true });
  await projectAdd(pack.url, farm.ws, farm.progress, { noSetup: true });
  assert.equal(readFileSync(template(farm, 'review'), 'utf-8'), 'v1\n');
});

test('a submodule that moves alone is an update, and its commit is recorded', async (t) => {
  const farm = await packFarm(t);
  const product = farm.remote('product', { 'README.md': 'product\n' });
  const files = packFiles(product.url);
  const inside = (prefix: string) =>
    Object.fromEntries(
      Object.entries(files).flatMap(([rel, content]) =>
        rel.startsWith(prefix) ? [[rel.slice(prefix.length), content]] : [],
      ),
    );
  const sub = farm.remote('app-farm', inside('projects/app-farm/'));
  const pack = farm.remote('team-pack', {
    'pack.json': files['pack.json'],
    'hooks/sync.sh': 'true\n',
  });
  git(
    pack.src,
    '-c',
    `http.sslCAInfo=${farm.server.env.GIT_SSL_CAINFO}`,
    'submodule',
    'add',
    '-q',
    '-b',
    'main',
    sub.url,
    'projects/app-farm',
  );
  const packSha = pack.push({});
  await projectAdd(pack.url, farm.ws, farm.progress, { noSetup: true });
  const first = git(sub.src, 'rev-parse', 'HEAD');
  assert.deepEqual(farm.pack().origin?.submodules, [
    { path: 'projects/app-farm', url: sub.url.replace(/\.git$/, ''), ref: 'main', sha: first },
  ]);

  await checkPackUpdates(farm.ws);
  const state = () => projectSourceStatus(farm.ws, 'app-farm')[0].check?.state;
  assert.equal(state(), 'current');
  const second = sub.push({ 'templates/worker.md': 'v2\n' });
  await checkPackUpdates(farm.ws);
  assert.equal(state(), 'update-available');
  await update(farm);
  assert.equal(readFileSync(template(farm), 'utf-8'), 'v2\n');
  assert.equal(farm.pack().origin?.installedSha, packSha);
  assert.equal(farm.pack().origin?.submodules?.[0].sha, second);
  // The stored answer now matches what is installed, without asking again.
  assert.equal(state(), 'current');
});

test('a recorded ref is followed by later adds and updates, and a rewritten tag is reported', async (t) => {
  const farm = await packFarm(t);
  const product = farm.remote('product', { 'README.md': 'product\n' });
  const pack = farm.remote('team-pack', packFiles(product.url));
  git(pack.src, 'tag', '-a', 'v1', '-m', 'v1');
  const tagged = pack.push({ 'projects/app-farm/templates/worker.md': 'main\n' });
  const shown = await plan(farm, { kind: 'import', source: pack.url, ref: 'v1' });
  assert.equal(shown.files.length > 0 && shown.files.every(({ change }) => change === 'add'), true);
  assert.equal(existsSync(farm.project()), false, 'planning installs nothing');
  await applyPackOperation({ ...shown, noSetup: true }, farm.ws, farm.progress);
  assert.equal(readFileSync(template(farm), 'utf-8'), 'v1\n');
  assert.equal(farm.pack().origin?.ref, 'v1');
  await projectAdd(pack.url, farm.ws, farm.progress, { noSetup: true });
  assert.equal(readFileSync(template(farm), 'utf-8'), 'v1\n');
  await checkPackUpdates(farm.ws);
  assert.equal(projectSourceStatus(farm.ws)[0].check?.state, 'current');

  // Move v1 to a commit that does not contain the old one.
  git(pack.src, 'checkout', '-q', '--orphan', 'other');
  git(pack.src, 'commit', '-q', '-m', 'rewritten');
  git(pack.src, 'tag', '-f', '-a', 'v1', '-m', 'v1 again');
  git(pack.src, 'push', '-q', '-f', join(farm.root, 'served/acme/team-pack.git'), 'v1');
  const moved = await plan(farm, UPDATE);
  assert.equal(moved.commits[0].rewritten, true);
  discardPlan(moved.operationId);

  // A tag moved forward is still a moved tag.
  git(pack.src, 'checkout', '-q', '--detach', 'v1');
  git(pack.src, 'commit', '-q', '--allow-empty', '-m', 'later');
  git(pack.src, 'tag', '-f', '-a', 'v1', '-m', 'v1 forward');
  git(pack.src, 'push', '-q', '-f', join(farm.root, 'served/acme/team-pack.git'), 'v1');
  await update(farm);
  git(pack.src, 'commit', '-q', '--allow-empty', '-m', 'latest');
  git(pack.src, 'tag', '-f', '-a', 'v1', '-m', 'v1 again forward');
  git(pack.src, 'push', '-q', '-f', join(farm.root, 'served/acme/team-pack.git'), 'v1');
  const forward = await plan(farm, UPDATE);
  assert.deepEqual([forward.commits[0].rewritten, forward.commits[0].commits], [true, 1]);
  discardPlan(forward.operationId);

  const back = await plan(farm, { ...UPDATE, ref: 'HEAD' });
  assert.equal(back.commits[0].to, tagged);
  await applyPackOperation(back, farm.ws, farm.progress);
  assert.equal(farm.pack().origin?.ref, undefined);
  assert.equal(readFileSync(template(farm), 'utf-8'), 'main\n');
});

test('a failed check keeps the last answer, and doctor reports it without a request', async (t) => {
  const { farm, pack } = await installed(t);
  pack.push({ 'projects/app-farm/templates/worker.md': 'v2\n' });
  await checkPackUpdates(farm.ws);
  const good = projectSourceStatus(farm.ws)[0].check;
  assert.equal(good?.state, 'update-available');
  await farm.server.stop();
  await checkPackUpdates(farm.ws);
  const failed = projectSourceStatus(farm.ws)[0].check;
  assert.equal(failed?.error, 'offline');
  assert.equal(failed?.state, 'update-available');
  assert.equal(failed?.lastCheckedAt, good?.lastCheckedAt);
  const [line] = packVersionChecks({ team: farm.pack() });
  assert.deepEqual(
    [line.ok, line.warn, line.hint],
    [true, true, 'farmslot project update app-farm'],
  );
  await assert.rejects(plan(farm, UPDATE), failsWith('SOURCE_OFFLINE'));
});

test('installing a newer commit than the last check saw raises no update', async (t) => {
  const { farm, pack } = await installed(t);
  await checkPackUpdates(farm.ws);
  pack.push({ 'projects/app-farm/templates/worker.md': 'v2\n' });
  await update(farm);
  assert.equal(projectSourceStatus(farm.ws)[0].check?.state, 'current');
  assert.equal(packVersionChecks({ team: farm.pack() })[0].warn, undefined);
  pack.push({ 'projects/app-farm/templates/worker.md': 'v3\n' });
  await checkPackUpdates(farm.ws);
  assert.equal(projectSourceStatus(farm.ws)[0].check?.state, 'update-available');
});

test('a project that follows a declared source is not updated through its pack', async (t) => {
  const { farm, pack } = await installed(t);
  pack.push({ 'projects/app-farm/templates/worker.md': 'v2\n' });
  const sources = currentFarmPaths('gateway').configFiles.sources;
  writeFiles(dirname(sources), { [basename(sources)]: { packs: { 'app-farm': {} } } });
  for (const project of ['app-farm', 'team'])
    await assert.rejects(plan(farm, { kind: 'update', project }), failsWith('SOURCE_BOUND'));
  assert.throws(
    () => updateInstalledPack('team', farm.ws, readState(farm.ws)!, farm.progress),
    failsWith('SOURCE_BOUND'),
  );
  assert.equal(readFileSync(template(farm), 'utf-8'), 'v1\n');
});

test('a required file that links to a secret elsewhere stays that link', async (t) => {
  const farm = await packFarm(t);
  const product = farm.remote('product', { 'README.md': 'product\n' });
  const files = packFiles(product.url);
  const requires = {
    files: [
      { path: 'fixtures/./key', sample: 'fixtures/key.sample', secret: true },
      { path: 'fixtures/token/', sample: 'fixtures/key.sample', secret: true },
      { path: 'linked/pin', sample: 'fixtures/key.sample', secret: true },
    ],
  };
  const pack = farm.remote('team-pack', {
    ...files,
    'projects/app-farm/project.json': { ...PROJECT_JSON, repo_url: product.url, requires },
    'projects/app-farm/fixtures/key.sample': 'fill me\n',
  });
  await projectAdd(pack.url, farm.ws, farm.progress, { noSetup: true });
  const key = join(farm.project(), 'fixtures', 'key');
  const secret = join(farm.root, 'secret');
  writeFileSync(secret, 'real\n');
  rmSync(key);
  symlinkSync(secret, key);
  pack.push({ 'projects/app-farm/templates/worker.md': 'v2\n' });
  await update(farm);
  assert.equal(readlinkSync(key), secret);
  rmSync(join(farm.project(), 'linked'), { recursive: true });
  symlinkSync('fixtures', join(farm.project(), 'linked'));
  writeFiles(farm.project(), {
    'fixtures/token': 'plain password\n',
    'fixtures/pin': 'plain password\n',
  });
  // It is not exported either, however the pack spells the path, nor without the pack's clone.
  writeFiles(farm.project(), { 'fixtures/.env': 'plain password\n' });
  rmSync(join(farm.ws.root, 'packs', 'team-pack'), { recursive: true });
  const { files: exported } = await exportProjectPack('app-farm', farm.ws, {
    out: join(farm.root, 'out.zip'),
  });
  assert.deepEqual(
    exported.filter((file) => file.includes('fixtures/')),
    ['projects/app-farm/fixtures/key.sample'],
  );
});

test('credentials in a pack URL are refused, never echoed, and dropped from older installs', async (t) => {
  const { farm, pack } = await installed(t);
  const secret = pack.url.replace('https://', 'https://user:hunter2@');
  for (const source of [secret, 'http://example.test/acme/pack', 'git://example.test/acme/pack'])
    await assert.rejects(
      projectAdd(source, farm.ws, farm.progress, { noSetup: true }),
      (error: unknown) => failsWith('SOURCE_REFUSED')(error) && !String(error).includes('hunter2'),
    );
  const state = readState(farm.ws)!;
  state.packs.team.source = secret;
  writeFiles(farm.ws.root, { 'state.json': state });
  git(join(farm.ws.root, 'packs', 'team-pack'), 'remote', 'set-url', 'origin', secret);
  updateInstalledPack('team', farm.ws, state, farm.progress);
  assert.equal(farm.pack().source, pack.url);
  assert.equal(
    git(join(farm.ws.root, 'packs', 'team-pack'), 'remote', 'get-url', 'origin'),
    pack.url,
  );
  assert.equal(
    farm.infos.some((line) => line.includes('hunter2')),
    false,
  );
});

test('an install older than provenance uses its clone as the base only while the hash proves it', async (t) => {
  const { farm, pack } = await installed(t);
  const forget = (hash: string) => {
    rmSync(join(farm.ws.root, 'packs', '.installed'), { recursive: true });
    const state = readState(farm.ws)!;
    delete state.packs.team.origin;
    state.packs.team.hash = hash;
    writeFiles(farm.ws.root, { 'state.json': state });
  };
  const { hashPackDir } = await import('./pack.js');
  const clone = join(farm.ws.root, 'packs', 'team-pack');
  forget(hashPackDir(clone));
  assert.equal(
    projectSourceStatus(farm.ws)[0].origin?.installedSha,
    git(pack.src, 'rev-parse', 'HEAD'),
  );
  pack.push({ 'projects/app-farm/templates/worker.md': 'v2\n' });
  await update(farm);
  assert.equal(readFileSync(template(farm), 'utf-8'), 'v2\n');

  forget('');
  assert.equal(projectSourceStatus(farm.ws)[0].origin, undefined);
  pack.push({ 'projects/app-farm/templates/worker.md': 'v3\n' });
  await assert.rejects(update(farm), failsWith('LOCAL_CONFLICT'));
});
