#!/usr/bin/env tsx
// Real `farmslot project import | status | update | export` against Git packs on a local HTTPS
// server, in a throwaway workspace. No gateway, no network, no model calls. ADR-089, PR 1.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startGitPackServer } from './lib/git-pack-server.mjs';

const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'project-import-')));
const workspace = path.join(root, 'ws');
const farmslotDir = path.join(workspace, 'farmslot');
const served = path.join(root, 'served');
const project = path.join(farmslotDir, 'projects/example-app-farm');
const started = Date.now();

type Json = Record<string, unknown>;
const readJson = (file: string): Json => JSON.parse(readFileSync(file, 'utf-8')) as Json;
const writeJson = (file: string, value: unknown) =>
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

function git(cwd: string, ...args: string[]): string {
  const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
  return execFileSync('git', [...identity, '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function repository(name: string): { src: string; push: (message: string) => string } {
  const src = path.join(root, 'src', name);
  const bare = path.join(served, 'acme', `${name}.git`);
  mkdirSync(src, { recursive: true });
  git(src, 'init', '-q', '-b', 'main');
  git(root, 'init', '-q', '--bare', '-b', 'main', bare);
  git(bare, 'config', 'uploadpack.allowFilter', 'true');
  return {
    src,
    push(message) {
      git(src, 'add', '-A');
      git(src, 'commit', '-q', '-m', message);
      git(src, 'push', '-q', '--tags', bare, 'main');
      return git(src, 'rev-parse', 'HEAD');
    },
  };
}

function step(label: string): void {
  console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${label}`);
}

mkdirSync(served);
mkdirSync(path.join(root, 'tmp'));
const server = await startGitPackServer(served, root);
try {
  // An install.sh workspace, with this checkout's lifecycle scripts.
  mkdirSync(path.join(farmslotDir, 'pool'), { recursive: true });
  mkdirSync(path.join(farmslotDir, 'projects'));
  for (const dir of ['scripts', 'packages', 'schemas', 'node_modules'])
    symlinkSync(path.join(checkout, dir), path.join(farmslotDir, dir));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...server.env,
    FARMSLOT_WORKSPACE: workspace,
    FARMSLOT_HOME: path.join(root, 'home'),
    // tsx caches here; a crowded shared temp dir makes every start slow.
    TMPDIR: path.join(root, 'tmp'),
    NODE_COMPILE_CACHE: path.join(root, 'tmp/compile-cache'),
    TSX_TSCONFIG_PATH: path.join(checkout, 'packages/cli/tsconfig.json'),
  };
  delete env.FARMSLOT_POOL_DIR;
  delete env.FARMSLOT_PROJECTS_DIR;
  const cli = (args: string[], expected = 0) => {
    const entry = path.join(checkout, 'packages/cli/src/entry.ts');
    const result = spawnSync(process.execPath, ['--import', 'tsx', entry, 'project', ...args], {
      cwd: checkout,
      env,
      encoding: 'utf-8',
    });
    const text = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, expected, `project ${args.join(' ')}\n${text}`);
    return { text, stdout: result.stdout };
  };
  /** Apply without a prompt. The exit code also carries doctor, which wants a built CLI on PATH. */
  const apply = (args: string[]) => {
    const entry = path.join(checkout, 'packages/cli/src/entry.ts');
    const argv = ['--import', 'tsx', entry, 'project', ...args, '--yes', '--json'];
    const result = spawnSync(process.execPath, argv, { cwd: checkout, env, encoding: 'utf-8' });
    const report = JSON.parse(result.stdout) as {
      applied?: boolean;
      failures?: string[];
      doctor?: { sections: Array<{ title: string; checks: Array<{ ok: boolean; name: string }> }> };
    };
    assert.deepEqual([report.applied, report.failures], [true, []], result.stderr);
    const failed = report.doctor?.sections.filter(({ checks }) => checks.some(({ ok }) => !ok));
    assert.deepEqual(failed?.filter(({ title }) => title !== 'CLI') ?? [], []);
  };
  const status = (...flags: string[]) =>
    (JSON.parse(cli(['status', '--json', ...flags]).stdout) as { projects: Json[] }).projects[0];

  const product = repository('example-app');
  writeFileSync(path.join(product.src, 'README.md'), 'product\n');
  product.push('init');
  const pack = repository('example-pack');
  cpSync(path.join(checkout, 'packs/example-app'), pack.src, { recursive: true });
  const manifest = readJson(path.join(pack.src, 'pack.json')) as {
    projects: Array<{ repo_url: string }>;
    hooks: Record<string, string>;
  };
  manifest.projects[0].repo_url = `${server.url}/acme/example-app.git`;
  delete manifest.hooks.pre_add;
  writeJson(path.join(pack.src, 'pack.json'), manifest);
  const template = 'projects/example-app-farm/fixtures/app.env.template';
  const first = pack.push('init');
  const url = `${server.url}/acme/example-pack.git`;
  step('packs served over HTTPS');

  // Without --yes nothing is installed; the scripts are listed with their content.
  const review = cli(['import', url, '--no-setup'], 1);
  assert.match(review.text, /hooks\/smoke\.sh/);
  assert.match(review.text, /run as your user, without a sandbox/);
  assert.equal(existsSync(project), false);
  const refused = cli(['import', url.replace('https://', 'https://u:hunter2@'), '--yes'], 1);
  assert.doesNotMatch(refused.text, /hunter2/);
  step('review shows the scripts and installs nothing');

  apply(['import', url, '--no-setup']);
  const installed = status();
  assert.equal((installed.origin as Json).installedSha, first);
  assert.equal(installed.localEdits, 0);
  const poolFile = path.join(farmslotDir, 'pool', readdirSync(path.join(farmslotDir, 'pool'))[0]);
  const pool = readJson(poolFile) as { slots: Json[] };
  assert.equal(pool.slots.length, 1);
  assert.ok(existsSync(path.join(String(pool.slots[0].repo), 'README.md')));
  step('imported: commit recorded, slot cloned');

  // What Command Center writes, plus a slot port, plus a local edit of a file the pack also moves.
  const settings = {
    auto_recovery: { enabled: true },
    backlog: { auto_dispatch: { enabled: true } },
  };
  const projectJson = path.join(project, 'project.json');
  writeJson(projectJson, { ...readJson(projectJson), ...settings });
  pool.slots[0].vars = { wallet_label: 'mine' };
  writeJson(poolFile, pool);
  const poolBefore = readFileSync(poolFile, 'utf-8');
  writeFileSync(path.join(pack.src, 'projects/example-app-farm/NOTES.md'), 'new upstream file\n');
  pack.push('add notes');
  assert.equal((status('--check').check as Json).state, 'update-available');
  apply(['update', 'example-app-farm']);
  const merged = readJson(projectJson);
  assert.deepEqual(
    [merged.auto_recovery, merged.backlog],
    [settings.auto_recovery, settings.backlog],
  );
  assert.ok(existsSync(path.join(project, 'NOTES.md')));
  assert.equal(readFileSync(poolFile, 'utf-8'), poolBefore);
  step('updated: settings and pool kept');

  const localTemplate = path.join(farmslotDir, template);
  writeFileSync(localTemplate, 'EDITED=here\n');
  writeFileSync(path.join(pack.src, template), 'EDITED=upstream\n');
  const third = pack.push('edit the template');
  assert.match(cli(['update', 'example-app-farm', '--yes'], 1).text, /1 conflict/);
  assert.equal(readFileSync(localTemplate, 'utf-8'), 'EDITED=here\n');
  apply(['update', 'example-app-farm', '--overwrite-local']);
  assert.equal(readFileSync(localTemplate, 'utf-8'), 'EDITED=upstream\n');
  const backups = path.join(farmslotDir, '.pack-sync-backups/example-app-farm');
  assert.ok(
    readdirSync(backups).some((stamp) => {
      const copy = path.join(backups, stamp, 'fixtures/app.env.template');
      return existsSync(copy) && readFileSync(copy, 'utf-8') === 'EDITED=here\n';
    }),
  );
  assert.equal((status().origin as Json).installedSha, third);
  step('conflict refused, then replaced with a backup');

  const archive = path.join(root, 'out.tar.gz');
  writeFileSync(path.join(project, 'NOTES.md'), `AKIA${'QWERTYUIOPASDFGH'}\n`);
  const leak = cli(['export', 'example-app-farm', '--out', archive], 1);
  assert.match(leak.text, /NOTES\.md/);
  assert.equal(existsSync(archive), false);
  writeFileSync(path.join(project, 'NOTES.md'), 'clean\n');
  cli(['export', 'example-app-farm', '--out', archive]);
  env.FARMSLOT_WORKSPACE = path.join(root, 'ws2');
  mkdirSync(path.join(root, 'ws2/farmslot'), { recursive: true });
  symlinkSync(path.join(checkout, 'scripts'), path.join(root, 'ws2/farmslot/scripts'));
  assert.match(cli(['import', archive, '--no-setup'], 1).text, /Nothing applied/);
  env.FARMSLOT_WORKSPACE = workspace;
  step('export stops on a planted key; the clean archive passes review elsewhere');

  await server.stop();
  const offline = status('--check').check as Json;
  assert.equal(offline.error, 'offline');
  step('offline check keeps the last answer');
  console.log('project import canary passed');
} finally {
  await server.stop();
  rmSync(root, { recursive: true, force: true });
}
