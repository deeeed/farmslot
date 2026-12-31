// A farm workspace and Git packs served over real HTTPS, for the import and update tests.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';

import { startGitPackServer } from '../../../../scripts/lib/git-pack-server.mjs';

import { type AddProgress, projectAdd } from './add.js';
import { PackOperationError } from './pack-error.js';
import { applyPackOperation, type PackRequest, planPackOperation } from './pack-operation.js';
import type { PoolConfig } from './pool-config.js';
import { readState, type Workspace, workspaceAt } from './workspace.js';

export function git(dir: string, ...args: string[]): string {
  const result = spawnSync(
    'git',
    [
      '-C',
      dir,
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@e.invalid',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'protocol.file.allow=always',
      ...args,
    ],
    { encoding: 'utf-8' },
  );
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

export function writeFiles(dir: string, files: Record<string, string | object>): void {
  for (const [rel, content] of Object.entries(files)) {
    const file = join(dir, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n',
    );
  }
}

export const readJson = <T = Record<string, unknown>>(file: string): T =>
  JSON.parse(readFileSync(file, 'utf-8')) as T;

export interface Remote {
  /** Working copy; commit here, then `push`. */
  src: string;
  url: string;
  /** Write files, commit, push, and return the commit. */
  push(files: Record<string, string | object>, message?: string): string;
}

export interface PackFarm {
  root: string;
  ws: Workspace;
  server: Awaited<ReturnType<typeof startGitPackServer>>;
  infos: string[];
  progress: AddProgress;
  /** A served repository with one commit of `files`. */
  remote(name: string, files: Record<string, string | object>): Remote;
  project(name?: string): string;
  pack(name?: string): NonNullable<ReturnType<typeof readState>>['packs'][string];
  pool(): PoolConfig;
}

export const PROJECT_JSON = {
  name: 'app-farm',
  default_branch: 'main',
  qa: { profiles: [{ id: 'smoke', title: 'Smoke', template_id: 'qa/default' }] },
};

/** The files of a pack `team` with the project `app-farm`, whose slots clone `productUrl`. */
export function packFiles(productUrl: string): Record<string, string | object> {
  return {
    'pack.json': {
      name: 'team',
      projects: [{ dir: 'projects/app-farm', platform: 'cli', slots: 1, short: 'app' }],
      hooks: { sync: 'bash hooks/sync.sh' },
    },
    'hooks/sync.sh': 'echo synced\n',
    '.gitignore': 'projects/app-farm/fixtures/.env\n',
    'projects/app-farm/project.json': { ...PROJECT_JSON, repo_url: productUrl },
    'projects/app-farm/setup/cli.sh': 'echo setup\n',
    'projects/app-farm/templates/worker.md': 'v1\n',
    'projects/app-farm/templates/review.md': 'v1\n',
  };
}

function setEnv(t: TestContext, values: Record<string, string>): void {
  const before = Object.keys(values).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of before)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
}

export async function packFarm(t: TestContext): Promise<PackFarm> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pack-farm-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const served = join(root, 'served');
  mkdirSync(served);
  const server = await startGitPackServer(served, root);
  t.after(() => server.stop());
  setEnv(t, { ...server.env, FARMSLOT_HOME: join(root, 'home') });
  const ws = workspaceAt(join(root, 'ws'));
  for (const script of ['sync-fixtures.sh', 'setup-slot.sh', 'preflight-slot.sh']) {
    writeFiles(ws.farmslotDir, { [`scripts/${script}`]: '#!/usr/bin/env bash\n' });
    chmodSync(join(ws.farmslotDir, 'scripts', script), 0o755);
  }
  const infos: string[] = [];
  const state = () => readState(ws) ?? assert.fail('no workspace state');
  return {
    root,
    ws,
    server,
    infos,
    progress: { step: () => {}, info: (message) => infos.push(message), childOutputToStderr: true },
    remote(name, files) {
      const src = join(root, 'src', name);
      const bare = join(served, 'acme', `${name}.git`);
      mkdirSync(src, { recursive: true });
      git(src, 'init', '-q', '-b', 'main');
      const push: Remote['push'] = (changed, message = 'change') => {
        writeFiles(src, changed);
        git(src, 'add', '-A');
        git(src, 'commit', '-q', '-m', message);
        git(src, 'push', '-q', '--tags', bare, 'HEAD');
        return git(src, 'rev-parse', 'HEAD');
      };
      git(root, 'init', '-q', '--bare', '-b', 'main', bare);
      push(files, 'init');
      return { src, url: `${server.url}/acme/${name}.git`, push };
    },
    project: (name = 'app-farm') => join(ws.projectsDir, name),
    pack: (name = 'team') => state().packs[name],
    pool: () => readJson<PoolConfig>(join(ws.farmslotDir, state().pool_file)),
  };
}

export const failsWith = (code: string) => (error: unknown) =>
  error instanceof PackOperationError && error.code === code;

export async function installed(t: TestContext) {
  const farm = await packFarm(t);
  const product = farm.remote('product', { 'README.md': 'product\n' });
  const pack = farm.remote('team-pack', packFiles(product.url));
  await projectAdd(pack.url, farm.ws, farm.progress, { noSetup: true });
  return { farm, product, pack };
}

export const plan = (farm: PackFarm, request: PackRequest) =>
  planPackOperation(request, farm.ws, farm.progress);
export const UPDATE: PackRequest = { kind: 'update', project: 'app-farm' };
export const template = (farm: PackFarm, name = 'worker') =>
  join(farm.project(), 'templates', `${name}.md`);

export async function update(farm: PackFarm, overwriteLocal?: string[]) {
  const { operationId, planId } = await plan(farm, UPDATE);
  return applyPackOperation({ operationId, planId, overwriteLocal }, farm.ws, farm.progress);
}
