#!/usr/bin/env tsx
// Real `farmslot project import | status | update | export` against Git packs on a local HTTPS
// server, in a throwaway workspace. No gateway, no network, no model calls (ADR-089).
// `e2e-project-import-ui.mts` does the same through a gateway and Command Center.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import {
  checkout,
  type Json,
  readJson,
  startImportFixture,
  stepLog,
  writeJson,
} from './lib/project-import-fixture.mts';

const step = stepLog();
const fixture = await startImportFixture('project-import', () => {});
const { root, workspace, farmslotDir, project, server, pack, first, url } = fixture;
try {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...fixture.env,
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

  const template = 'projects/example-app-farm/fixtures/app.env.template';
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
