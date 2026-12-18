// Real-git fixtures shared by parallel-clone.test.ts and parallel-clone.live.ts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import type { PoolConfig } from './pool-config.js';
import { type Workspace, workspaceAt, type WorkspaceState } from './workspace.js';

const realGit = spawnSync('which', ['git'], { encoding: 'utf-8' }).stdout.trim();

function git(...args: string[]): void {
  const result = spawnSync(
    realGit,
    ['-c', 'user.email=dev@example.com', '-c', 'user.name=Dev', ...args],
    { encoding: 'utf-8' },
  );
  assert.equal(result.status, 0, result.stderr);
}

/** A bare repo with one commit on main. */
export function bareRepo(root: string): string {
  const src = join(root, 'src-repo');
  git('init', '-q', '-b', 'main', src);
  writeFileSync(join(src, 'README.md'), 'fixture\n');
  git('-C', src, 'add', 'README.md');
  git('-C', src, 'commit', '-q', '-m', 'init');
  const repo = join(root, 'repo.git');
  git('clone', '-q', '--bare', src, repo);
  git('-C', repo, 'config', 'uploadpack.allowFilter', 'true');
  return repo;
}

/**
 * Put a `git` on PATH that runs the real one, but holds each clone open briefly and records how
 * many clones are in flight when it starts. A clone whose target dir is named in `failDir` runs
 * to completion and then exits 1, leaving its directory behind like a clone cut short.
 */
export function installGitShim(
  t: TestContext,
  root: string,
): { peakLog: string; active: string; failDir: string } {
  const bin = join(root, 'bin');
  const active = join(root, 'active');
  const failDir = join(root, 'fail');
  const peakLog = join(root, 'peak.log');
  for (const dir of [bin, active, failDir]) mkdirSync(dir);
  writeFileSync(
    join(bin, 'git'),
    `#!/usr/bin/env bash
if [ "\${1:-}" != "clone" ]; then exec "${realGit}" "$@"; fi
mkdir "${active}/$$"
ls "${active}" | wc -l | tr -d ' ' >> "${peakLog}"
sleep 0.2
"${realGit}" "$@"; rc=$?
target="\${@: -1}"
if [ -e "${failDir}/\$(basename "$target")" ]; then rc=1; fi
rmdir "${active}/$$"
exit $rc
`,
  );
  chmodSync(join(bin, 'git'), 0o755);
  const previous = process.env.PATH ?? '';
  process.env.PATH = `${bin}:${previous}`;
  t.after(() => {
    process.env.PATH = previous;
  });
  return { peakLog, active, failDir };
}

export function peaks(peakLog: string): number[] {
  return readFileSync(peakLog, 'utf-8').trim().split('\n').map(Number);
}

/** A workspace whose lifecycle scripts are stubs running `scriptBody`, with an empty pool `m`. */
export function writeWorkspace(root: string, scriptBody = ''): Workspace {
  const ws = workspaceAt(join(root, 'ws'));
  const scriptsDir = join(ws.farmslotDir, 'scripts');
  mkdirSync(scriptsDir, { recursive: true });
  mkdirSync(join(ws.farmslotDir, 'pool'), { recursive: true });
  for (const script of ['sync-fixtures.sh', 'setup-slot.sh', 'preflight-slot.sh']) {
    writeFileSync(join(scriptsDir, script), `#!/usr/bin/env bash\n${scriptBody}\n`);
    chmodSync(join(scriptsDir, script), 0o755);
  }
  writeFileSync(
    join(ws.farmslotDir, 'pool', 'm.json'),
    JSON.stringify({ machine: 'm', host: 'localhost', ssh_user: 'dev', slots: [] }, null, 2),
  );
  const state: WorkspaceState = {
    schema_version: 1,
    source: { mode: 'local', path: ws.farmslotDir },
    machine: 'm',
    pool_file: 'pool/m.json',
    packs: {},
    pool_migrations: { applied: [] },
  };
  writeFileSync(ws.statePath, JSON.stringify(state, null, 2));
  return ws;
}

/** A pack with one iOS project `<short>-farm` of `slots` slots cloned from `repo`. */
export function writePack(
  dir: string,
  name: string,
  short: string,
  slots: number,
  repo: string,
): void {
  const projDir = join(dir, 'projects', `${short}-farm`);
  mkdirSync(join(projDir, 'setup'), { recursive: true });
  writeFileSync(join(projDir, 'setup', 'ios.sh'), '#!/usr/bin/env bash\n');
  writeFileSync(
    join(projDir, 'project.json'),
    JSON.stringify({
      name: `${short}-farm`,
      repo_url: repo,
      default_branch: 'main',
      qa: {
        default_profile: 'smoke',
        profiles: [{ id: 'smoke', title: 'Smoke', template_id: 'qa/default' }],
      },
    }),
  );
  writeFileSync(
    join(dir, 'pack.json'),
    JSON.stringify({
      name,
      projects: [{ dir: `projects/${short}-farm`, platform: 'ios', slots, short }],
    }),
  );
}

export function readPoolAt(ws: Workspace): PoolConfig {
  return JSON.parse(readFileSync(join(ws.farmslotDir, 'pool', 'm.json'), 'utf-8')) as PoolConfig;
}

export function readStateAt(ws: Workspace): WorkspaceState {
  return JSON.parse(readFileSync(ws.statePath, 'utf-8')) as WorkspaceState;
}

/** The pool holds exactly `ids`, with no dev-server/Metro port or simulator shared. */
export function assertDisjointSlots(pool: PoolConfig, ids: string[]): void {
  assert.deepEqual(pool.slots.map((slot) => slot.id).sort(), ids);
  const ports = pool.slots.flatMap((slot) => {
    const devServer = slot.resources?.['dev-server'] ?? {};
    return [devServer.port, devServer.metro_port];
  });
  assert.equal(new Set(ports).size, ports.length, `duplicate ports: ${ports.join(',')}`);
  const simulators = pool.slots.map((slot) => slot.resources?.['ios-sim']?.simulator);
  assert.equal(new Set(simulators).size, ids.length, `duplicate sims: ${simulators.join(',')}`);
}
