// A disposable farm for coverage tests: two hosts with their own Runway cache directories, real Git
// checkouts and a real `native_coverage` hook process. Import before anything that reads the farm
// environment; call `createCoverageFarm` before importing gateway modules.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import '../core/hermetic-git.test-support.js';

/**
 * The hook: the fingerprint is the commit's `ios` tree, a cached build covers its own commit and
 * descendants with the same tree. Mirrors what a project resolver reports, without its network.
 */
const HOOK = `
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
const cache = process.env.FIXTURE_RUNWAY_CACHE;
const history = process.env.FARMSLOT_PREPARE_HISTORY_GIT_DIR;
const git = (...args) => execFileSync('git', [...(history ? ['--git-dir', history] : []), ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const attempt = (run) => { try { return run(); } catch { return undefined; } };
const bases = process.env.FARMSLOT_COVERAGE_BASE_SHAS.split(' ');
appendFileSync(path.join(cache, '..', 'hook-calls.jsonl'), JSON.stringify({ cwd: process.cwd(), machine: process.env.FARMSLOT_MACHINE, bases }) + '\\n');
const override = path.join(cache, 'hook.json');
if (existsSync(override)) {
  const { exitCode, stdout = '', stderr = '', delayMs = 0 } = JSON.parse(readFileSync(override, 'utf8'));
  if (delayMs) {
    process.on('SIGTERM', () => {});
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
  }
  if (exitCode !== undefined) {
    process.stdout.write(stdout); process.stderr.write(stderr); process.exit(exitCode);
  }
}
const builds = readdirSync(cache).filter((run) => existsSync(path.join(cache, run, 'App.app')))
  .map((run) => JSON.parse(readFileSync(path.join(cache, run, 'metadata.json'), 'utf8')));
const cases = bases.map((baseSha) => {
  const nativeFingerprint = attempt(() => git('rev-parse', '--verify', baseSha + ':ios'));
  if (!nativeFingerprint) return { baseSha, status: 'unverified', detail: 'commit not in this checkout' };
  const build = builds.find(({ revision }) => revision === baseSha
    || (attempt(() => git('merge-base', '--is-ancestor', revision, baseSha)) !== undefined
      && git('rev-parse', revision + ':ios') === nativeFingerprint));
  return build
    ? { baseSha, status: 'covered', nativeFingerprint, artifact: { runId: build.runId, revision: build.revision, match: build.revision === baseSha ? 'exact' : 'ancestor', source: 'cache' } }
    : { baseSha, status: 'missing-native-build', nativeFingerprint, detail: 'no native-matching build cached' };
});
console.log('resolver chatter before the report');
console.log(JSON.stringify({ cases }));
`;

export const COVERAGE_PROJECT = 'app-farm';

export interface CoverageFarm {
  root: string;
  /** native v1, JS-only on v1, native v2, JS-only on v2. */
  commits: { nativeV1: string; jsOnV1: string; nativeV2: string; jsOnV2: string };
  repo(slotId: string): string;
  git(cwd: string, ...args: string[]): string;
  addBuild(machine: string, runId: string, revision: string): void;
  removeBuild(machine: string, runId: string): void;
  /** Delays the hook on one host, or with an exit code replaces its answer, until cleared. */
  overrideHook(
    machine: string,
    result?: { exitCode?: number; stdout?: string; stderr?: string; delayMs?: number },
  ): void;
  hookCalls(): { cwd: string; machine: string; bases: string[] }[];
  setSlots(rows?: Record<string, Record<string, unknown>>): void;
  dispose(): void;
}

const MACHINES = { alpha: ['alpha-1', 'alpha-2'], beta: ['beta-1'] } as const;

export function createCoverageFarm(): CoverageFarm {
  const root = mkdtempSync(path.join(os.tmpdir(), 'farmslot-coverage-'));
  const write = (file: string, value: unknown) => {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, typeof value === 'string' ? value : `${JSON.stringify(value)}\n`);
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  const repo = (slotId: string) => path.join(root, 'repos', slotId);
  const cache = (machine: string) => path.join(root, 'cache', machine);

  write('CLAUDE.md', '# Disposable farm\n');
  write('scripts/dev.sh', '#!/bin/sh\n');
  write('services/gateway/package.json', '{}');
  write('hook/coverage.mjs', HOOK);
  write(`projects/${COVERAGE_PROJECT}/project.json`, {
    name: COVERAGE_PROJECT,
    hooks: { native_coverage: `node '${path.join(root, 'hook/coverage.mjs')}'` },
    prepare: {
      default: 'runway',
      profiles: {
        runway: { phases: ['git', 'preflight'], pinned_kind: 'runway' },
        full: { phases: ['git', 'preflight'], pinned_kind: 'source' },
      },
      pinned_profiles: { ios: ['runway', 'full'], android: ['runway'] },
    },
    slot_selection: { physical_devices: 'on-request' },
  });

  const origin = path.join(root, 'origin');
  mkdirSync(path.join(origin, 'ios'), { recursive: true });
  git(origin, 'init', '--initial-branch=main');
  const commit = (file: string, content: string) => {
    writeFileSync(path.join(origin, file), content);
    git(origin, 'add', '.');
    git(origin, 'commit', '-m', `${file} ${content}`);
    return git(origin, 'rev-parse', 'HEAD');
  };
  const commits = {
    nativeV1: commit('ios/Podfile.lock', 'v1'),
    jsOnV1: commit('app.js', 'one'),
    nativeV2: commit('ios/Podfile.lock', 'v2'),
    jsOnV2: commit('app.js', 'two'),
  };
  const rows: Record<string, unknown>[] = [];
  for (const [machine, slots] of Object.entries(MACHINES)) {
    mkdirSync(cache(machine), { recursive: true });
    write(`pool/${machine}.json`, {
      machine,
      project: COVERAGE_PROJECT,
      platform: 'ios',
      host: 'localhost',
      env: { FIXTURE_RUNWAY_CACHE: cache(machine) },
      slots: slots.map((id) => ({ id, repo: repo(id), session: id, enabled: true })),
    });
    for (const slot of slots) {
      git(root, 'clone', '--quiet', origin, repo(slot));
      rows.push({
        slot,
        machine,
        platform: 'ios',
        project: COVERAGE_PROJECT,
        enabled: true,
        lifecycle: 'ready',
      });
    }
  }
  const statusFile = path.join(root, 'status.json');
  const setSlots: CoverageFarm['setSlots'] = (changes = {}) =>
    write('status.json', {
      checked_at: new Date().toISOString(),
      slots: rows.map((row) => ({ ...row, ...changes[String(row.slot)] })),
    });
  setSlots();
  Object.assign(process.env, {
    NODE_TEST_CONTEXT: '1',
    FARMSLOT_ROOT: root,
    FARMSLOT_HOME: path.join(root, 'home'),
    FARMSLOT_POOL_DIR: path.join(root, 'pool'),
    FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
    FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
    FARMSLOT_NATIVE_STATE_DIR: path.join(root, 'native'),
    FARMSLOT_TEST_STATUS_FILE: statusFile,
    FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
    FARMSLOT_DISABLE_ORCHESTRATION: '1',
  });

  const calls = path.join(root, 'cache', 'hook-calls.jsonl');
  return {
    root,
    commits,
    repo,
    git,
    addBuild(machine, runId, revision) {
      write(`cache/${machine}/${runId}/metadata.json`, { runId, revision });
      write(`cache/${machine}/${runId}/App.app/binary`, runId);
    },
    removeBuild: (machine, runId) => rmSync(path.join(cache(machine), runId), { recursive: true }),
    overrideHook(machine, result) {
      if (result) write(`cache/${machine}/hook.json`, result);
      else rmSync(path.join(cache(machine), 'hook.json'), { force: true });
    },
    hookCalls() {
      if (!readdirSync(path.dirname(calls)).includes(path.basename(calls))) return [];
      const lines = readFileSync(calls, 'utf8').trim().split('\n');
      rmSync(calls);
      return lines.map((line) => JSON.parse(line));
    },
    setSlots,
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}
