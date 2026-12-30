import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { retainTaskExecution } from '../../agent-runtime/src/task-init/execution-provenance.js';
import { readProject } from '../src/harness/context.js';
import { projectTaskExecution, withTaskProjectHost } from '../src/harness/project-helpers.js';
import { withProjectRecipeHost } from '../src/harness/project-host.js';

const PROVIDER_MJS =
  "export const createProvider = () => ({ runtime: { id: 'headless', sdkVersion: 1, headless: true, packageRoot: import.meta.dirname, runtimeStatus: async () => ({ decision: 'ready', reasons: [] }), resolveSlotPorts() {}, logSources: () => [], appLogSource: () => null, devServer: { portEnv: [] }, hints: {}, runtimeContext: {}, harness: { verify: async () => ({ ok: true }) }, launch: async () => { throw new Error('unexpected launch'); }, actions: { manifestPath: () => '', semantic: [], cdpTarget: { transport: 'none' } } } });\n";

const writeFile = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const writeJson = (file: string, value: unknown) => writeFile(file, JSON.stringify(value));

test('a task bound through a provider package alias reopens on the same renamed provider', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'task-provider-alias-')));
  const previousHome = process.env.FARMSLOT_HOME;
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const sub = (name: string) => path.join(root, name);
  process.env.FARMSLOT_HOME = sub('home');
  fs.mkdirSync(sub('home'));

  const checkout = sub('checkout');
  writeFile(path.join(checkout, '.gitignore'), '.runtime\nartifacts\ntemp\n');
  writeFile(path.join(checkout, 'README.md'), 'product checkout\n');
  const git = (...args: string[]) => execFileSync('git', ['-C', checkout, ...args]);
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=P', '-c', 'user.email=p@x', '-c', 'commit.gpgsign=false', 'add', '.');
  git(
    '-c',
    'user.name=P',
    '-c',
    'user.email=p@x',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'init',
  );

  const provider = sub('provider-root');
  writeJson(path.join(provider, 'package.json'), {
    name: '@org/probe-harness',
    version: '2.0.0',
    type: 'module',
    exports: { './provider': './provider.mjs' },
  });
  writeFile(path.join(provider, 'provider.mjs'), PROVIDER_MJS);

  const dist = sub('dist');
  writeJson(path.join(dist, 'package.json'), { name: '@farmslot/cli', version: '1.0.0' });
  writeFile(path.join(dist, 'farmslot'), '#!/usr/bin/env node\n');

  const configPath = path.join(sub('pack'), 'project.json');
  writeJson(configPath, {
    name: 'probe-alias',
    repoUrl: '',
    paths: { runtimeDir: '.runtime', artifactDir: 'artifacts' },
    recipe: {
      adapter: 'headless',
      provider: {
        module: '@deeeed/probe-harness/provider',
        package: '@deeeed/probe-harness',
        packageAliases: ['@org/probe-harness'],
        root: { env: 'PROBE_HARNESS_ROOT' },
      },
    },
  });
  writeJson(path.join(sub('pool'), 'local.json'), {
    host: 'localhost',
    project: 'probe-alias',
    env: { PROBE_HARNESS_ROOT: provider },
    slots: [{ id: 'slot-1', repo: checkout }],
  });

  const execution = await withProjectRecipeHost(
    {
      command: 'task',
      cwd: checkout,
      tokens: ['--project', 'probe-alias', '--target', checkout],
      projects: [{ root: sub('pack'), config: readProject(configPath) }],
      slotPoolDir: sub('pool'),
      load: { env: { ...process.env } },
    },
    (host) => {
      assert.equal(host.context.project?.provider.package, '@org/probe-harness');
      return projectTaskExecution(host, {
        distributionRoot: dist,
        packageRoot: dist,
        executable: path.join(dist, 'farmslot'),
      });
    },
  );
  const taskDir = sub('task');
  fs.mkdirSync(taskDir);
  await retainTaskExecution(taskDir, execution);

  await withTaskProjectHost(
    {
      command: 'mark',
      cwd: checkout,
      tokens: [],
      projects: [],
      slotPoolDir: sub('pool'),
      load: { env: { ...process.env } },
    },
    taskDir,
    async (host) => {
      assert.equal(host.context.project?.provider.root, provider);
      assert.equal(host.context.project?.provider.package, '@org/probe-harness');
      assert.equal(host.context.project?.provider.module, path.join(provider, 'provider.mjs'));
    },
  );
});
