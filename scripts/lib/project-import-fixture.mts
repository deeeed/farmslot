// A throwaway install.sh workspace and Git packs on a local HTTPS server, for the project import
// canaries. No network, no model calls.
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startGitPackServer } from './git-pack-server.mjs';

export type Json = Record<string, unknown>;
export const readJson = (file: string): Json => JSON.parse(readFileSync(file, 'utf-8')) as Json;
export const writeJson = (file: string, value: unknown) =>
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

/** The checkout under test. */
export const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function git(cwd: string, ...args: string[]): string {
  const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
  return execFileSync('git', [...identity, '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** `packChanges` edits the example pack's manifest before its first commit. */
export async function startImportFixture(name: string, packChanges: (manifest: Json) => void) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), `${name}-`)));
  const workspace = path.join(root, 'ws');
  const farmslotDir = path.join(workspace, 'farmslot');
  const served = path.join(root, 'served');
  mkdirSync(served);
  mkdirSync(path.join(root, 'tmp'));
  const server = await startGitPackServer(served, root);

  const repository = (repo: string) => {
    const src = path.join(root, 'src', repo);
    const bare = path.join(served, 'acme', `${repo}.git`);
    mkdirSync(src, { recursive: true });
    git(src, 'init', '-q', '-b', 'main');
    git(root, 'init', '-q', '--bare', '-b', 'main', bare);
    git(bare, 'config', 'uploadpack.allowFilter', 'true');
    return {
      src,
      push(message: string): string {
        git(src, 'add', '-A');
        git(src, 'commit', '-q', '-m', message);
        git(src, 'push', '-q', '--tags', bare, 'main');
        return git(src, 'rev-parse', 'HEAD');
      },
    };
  };

  // This checkout's own lifecycle scripts, in a farm without projects.
  mkdirSync(path.join(farmslotDir, 'pool'), { recursive: true });
  mkdirSync(path.join(farmslotDir, 'projects'));
  for (const dir of ['scripts', 'services', 'packages', 'schemas', 'node_modules'])
    symlinkSync(path.join(checkout, dir), path.join(farmslotDir, dir));

  // What makes a directory a Farmslot root.
  writeFileSync(path.join(farmslotDir, 'CLAUDE.md'), '# Project import fixture\n');

  // The example pack makes its own product repository; here it is served like a real one.
  const product = repository('example-app');
  execFileSync('bash', [path.join(checkout, 'packs/example-app/hooks/pre-add.sh')], {
    env: { ...process.env, FARMSLOT_REPOS_DIR: path.join(root, 'seed') },
    stdio: 'pipe',
  });
  cpSync(path.join(root, 'seed/example-app-src'), product.src, {
    recursive: true,
    filter: (file) => path.basename(file) !== '.git',
  });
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
  packChanges(manifest);
  writeJson(path.join(pack.src, 'pack.json'), manifest);

  return {
    root,
    workspace,
    farmslotDir,
    /** The one project of the pack, as installed. */
    project: path.join(farmslotDir, 'projects/example-app-farm'),
    server,
    pack,
    first: pack.push('init'),
    url: `${server.url}/acme/example-pack.git`,
    env: {
      ...server.env,
      FARMSLOT_WORKSPACE: workspace,
      FARMSLOT_HOME: path.join(root, 'home'),
      // tsx caches here; a crowded shared temp dir makes every start slow.
      TMPDIR: path.join(root, 'tmp'),
      NODE_COMPILE_CACHE: path.join(root, 'tmp/compile-cache'),
    },
  };
}

/** Lines with the seconds since the canary started. */
export function stepLog(): (label: string) => void {
  const started = Date.now();
  return (label) => console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${label}`);
}
