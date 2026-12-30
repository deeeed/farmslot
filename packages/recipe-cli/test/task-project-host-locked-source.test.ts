import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { retainTaskExecution } from '../../agent-runtime/src/task-init/execution-provenance.js';
import { readProject } from '../src/harness/context.js';
import { projectTaskExecution } from '../src/harness/project-helpers.js';
import { withProjectRecipeHost } from '../src/harness/project-host.js';

const PROVIDER_MJS =
  "export const createProvider = () => ({ runtime: { id: 'headless', sdkVersion: 1, headless: true, packageRoot: import.meta.dirname, runtimeStatus: async () => ({ decision: 'ready', reasons: [] }), resolveSlotPorts() {}, logSources: () => [], appLogSource: () => null, devServer: { portEnv: [] }, hints: {}, runtimeContext: {}, harness: { verify: async () => ({ ok: true }) }, launch: async () => { throw new Error('unexpected launch'); }, actions: { manifestPath: () => '', semantic: [], cdpTarget: { transport: 'none' } } } });\n";
const COMMIT = 'a'.repeat(40);
const DIGEST = 'b'.repeat(64);

const writeFile = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

test('a task-bound recipe command inside a locked run rebinds its admitted source provider', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'task-locked-source-')));
  const saved = {
    home: process.env.FARMSLOT_HOME,
    task: process.env.FARMSLOT_TASK_DIR,
  };
  t.after(() => {
    for (const [name, value] of [
      ['FARMSLOT_HOME', saved.home],
      ['FARMSLOT_TASK_DIR', saved.task],
    ] as const)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const sub = (name: string) => path.join(root, name);
  process.env.FARMSLOT_HOME = sub('home');
  fs.mkdirSync(sub('home'));
  const checkout = sub('checkout');
  writeFile(path.join(checkout, '.gitignore'), '.runtime\nartifacts\ntemp\n');
  writeFile(path.join(checkout, 'README.md'), 'product checkout\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', checkout, '-c', 'user.name=P', '-c', 'user.email=p@x', ...args]);
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'init');

  // The admitted (read-only in production) provider source and a pool checkout it must beat.
  const materialized = sub('materialized-provider');
  writeFile(path.join(materialized, 'provider.mjs'), PROVIDER_MJS);
  const pool = sub('pool-provider');
  writeFile(path.join(pool, 'provider.mjs'), PROVIDER_MJS);
  for (const dir of [materialized, pool])
    writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: '@org/locked-harness', version: '1.0.0', type: 'module' }),
    );
  const dist = sub('dist');
  writeFile(
    path.join(dist, 'package.json'),
    JSON.stringify({ name: '@farmslot/cli', version: '1.0.0' }),
  );
  writeFile(path.join(dist, 'farmslot'), '#!/usr/bin/env node\n');
  // A recorded recipe library, and a loose checkout that is not the task's recorded library.
  const shared = sub('shared-library');
  writeFile(path.join(shared, 'recipes', 'flow.md'), 'recorded library\n');
  const libraryGit = (...args: string[]) =>
    execFileSync('git', ['-C', shared, '-c', 'user.name=P', '-c', 'user.email=p@x', ...args]);
  libraryGit('init', '-q', '-b', 'main');
  libraryGit('add', '.');
  libraryGit('-c', 'commit.gpgsign=false', 'commit', '-qm', 'library');
  const revision = libraryGit('rev-parse', 'HEAD').toString().trim();
  const loose = sub('loose-library');
  writeFile(path.join(loose, 'recipes', 'flow.md'), 'loose override\n');
  const configPath = path.join(sub('pack'), 'project.json');
  writeFile(
    configPath,
    JSON.stringify({
      name: 'locked-task',
      repoUrl: '',
      paths: { runtimeDir: '.runtime', artifactDir: 'artifacts' },
      recipe: {
        adapter: 'headless',
        provider: { module: 'provider.mjs', root: { sourceId: 'harness', entry: '.' } },
        libraries: [{ name: 'shared', owner: 'example', source: shared, revision }],
      },
    }),
  );
  const env = {
    ...process.env,
    FARMSLOT_SOURCE_RECEIPT: '/receipts/locked.json',
    FARMSLOT_SOURCE_LOCK_DIGEST: DIGEST,
    MM_HARNESS_PACKAGE_ROOT: pool,
  };
  const binding =
    (bound: string, lockDigest = DIGEST) =>
    () => ({
      root: bound,
      commit: COMMIT,
      lockDigest,
    });
  const projects = [{ root: sub('pack'), config: readProject(configPath) }];
  const execution = await withProjectRecipeHost(
    {
      command: 'task',
      cwd: checkout,
      tokens: ['--project', 'locked-task', '--target', checkout],
      projects,
      load: { env },
      resolveSourceBinding: binding(materialized),
    },
    (host) =>
      projectTaskExecution(host, {
        distributionRoot: dist,
        packageRoot: dist,
        executable: path.join(dist, 'farmslot'),
      }),
  );
  const taskDir = sub('task');
  fs.mkdirSync(taskDir);
  await retainTaskExecution(taskDir, execution);
  process.env.FARMSLOT_TASK_DIR = taskDir;
  const run = (resolveSourceBinding?: ReturnType<typeof binding>, tokens: string[] = []) =>
    withProjectRecipeHost(
      {
        command: 'run',
        cwd: checkout,
        tokens,
        projects: [],
        load: { env },
        ...(resolveSourceBinding ? { resolveSourceBinding } : {}),
      },
      async (host) => ({
        ...host.context.project!.provider,
        library: host.librarySources.find((source) => source.name === 'shared')?.root,
      }),
    );

  const provider = await run(binding(materialized));
  assert.equal(provider.root, materialized);
  assert.equal(provider.module, path.join(materialized, 'provider.mjs'));
  assert.equal(provider.identity.head, COMMIT);
  // No verified resolver, another admitted tree, or another lock: refused before import.
  await assert.rejects(run(), { code: 'SOURCE_LOCK_REQUIRED' });
  await assert.rejects(run(binding(pool)), { code: 'SOURCE_DRIFT' });
  await assert.rejects(run(binding(materialized, 'c'.repeat(64))), { code: 'SOURCE_DRIFT' });

  // Naming the task's own recorded library runs its retained copy, as in an unlocked task.
  const recorded = await run(binding(materialized), ['--library', `shared=${shared}`]);
  assert.equal(recorded.root, materialized);
  assert.equal(recorded.library, provider.library);
  assert.ok(recorded.library, 'the recorded library stays bound');
  // A loose checkout, or a library the task never recorded, is an undeclared override.
  await assert.rejects(run(binding(materialized), ['--library', `shared=${loose}`]), {
    code: 'SOURCE_UNDECLARED',
  });
  await assert.rejects(run(binding(materialized), ['--library', `other=${loose}`]), {
    code: 'SOURCE_UNDECLARED',
  });
});
