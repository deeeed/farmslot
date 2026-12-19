// A disposable farm for slot upkeep tests: real Git remotes and checkouts, the real status file and
// run store, real fixture sync, and an empty private tmux directory. Nothing is mocked.
// Import it before any gateway module, which read their paths from the environment.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../../../../', import.meta.url));
// A short root: tmux socket paths are length-limited.
export const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'upkeep-')));
for (const key of Object.keys(process.env))
  if (/^(FARMSLOT_|GATEWAY_|GIT_|TMUX)/.test(key)) delete process.env[key];
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_ROOT: root,
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_NATIVE_STATE_DIR: path.join(root, 'native'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
  TMUX_TMPDIR: path.join(root, 'tmux'),
  GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
});
for (const name of ['home', 'pool', 'projects/proof/fixtures', 'runs', 'tmux', 'repos'])
  await mkdir(path.join(root, name), { recursive: true, mode: 0o700 });
for (const name of ['scripts', 'packages', 'services', 'node_modules', 'schemas', 'CLAUDE.md'])
  await symlink(path.join(source, name), path.join(root, name));
await writeFile(
  path.join(root, 'gitconfig'),
  '[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n[protocol "file"]\n\tallow = always\n[gc]\n\tauto = 0\n',
);
// The run store can still be writing its index; retry instead of failing on a non-empty folder.
after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();

export async function commitFile(repo: string, name: string, content: string): Promise<string> {
  await writeFile(path.join(repo, name), content);
  git(repo, 'add', '--', name);
  git(repo, 'commit', '-qm', `test: ${name}`);
  return git(repo, 'rev-parse', 'HEAD');
}

const repos = path.join(root, 'repos');
export const seed = path.join(repos, 'seed');
export const moduleSeed = path.join(repos, 'module-seed');
const remote = path.join(repos, 'remote.git');
const moduleRemote = path.join(repos, 'module.git');
for (const [checkout, bare] of [
  [moduleSeed, moduleRemote],
  [seed, remote],
] as const) {
  execFileSync('git', ['init', '-q', '--bare', bare]);
  execFileSync('git', ['clone', '-q', bare, checkout], { stdio: 'pipe' });
}
await commitFile(moduleSeed, 'sdk.txt', 'one\n');
git(moduleSeed, 'push', '-q', 'origin', 'main');
await writeFile(path.join(seed, '.gitignore'), 'fixture.txt\n.agent/\n');
git(seed, 'add', '.gitignore');
git(seed, 'submodule', '--quiet', 'add', moduleRemote, 'sdk');
await commitFile(seed, 'file.txt', 'baseline\n');
git(seed, 'push', '-q', 'origin', 'main');

/** Land a commit on the default branch. */
export async function advanceMain(name: string): Promise<string> {
  const head = await commitFile(seed, name, `${name}\n`);
  git(seed, 'push', '-q', 'origin', 'main');
  return head;
}

/** Land a commit that records a newer submodule commit, which older checkouts do not have. */
export async function advanceSubmodule(name: string): Promise<string> {
  const head = await commitFile(moduleSeed, name, `${name}\n`);
  git(moduleSeed, 'push', '-q', 'origin', 'main');
  git(path.join(seed, 'sdk'), 'pull', '-q', 'origin', 'main');
  git(seed, 'commit', '-qam', `test: sdk ${name}`);
  git(seed, 'push', '-q', 'origin', 'main');
  return head;
}

const fixtureFile = path.join(root, 'projects/proof/fixtures/fixture.txt');
await writeFile(fixtureFile, 'synced\n');

/** Write the project's settings, with its fixture hook present or failing. */
export async function configureProject(autoRecycle?: object): Promise<void> {
  await writeFile(
    path.join(root, 'projects/proof/project.json'),
    JSON.stringify({
      name: 'proof',
      default_branch: 'main',
      hooks: {},
      fixtures: { templates: [{ src: 'fixture.txt', dst: 'fixture.txt' }] },
      ...(autoRecycle ? { auto_recycle: autoRecycle } : {}),
    }),
  );
}
await configureProject();

const slots: Array<{ id: string; repo: string; session: string }> = [];
export const repoOf = (slotId: string): string => path.join(repos, slotId);

/** A slot with its own clone of the remote, registered in the pool. */
export function addCheckout(slotId: string): string {
  const repo = repoOf(slotId);
  execFileSync('git', ['clone', '-q', '--recurse-submodules', remote, repo], { stdio: 'pipe' });
  slots.push({ id: slotId, repo, session: `upkeep-${slotId}` });
  return repo;
}

/** Write the pool and one status row per checkout; `fields` is what each slot's row overrides. */
export async function writeFleet(fields: Record<string, Record<string, unknown>>): Promise<void> {
  await writeFile(
    path.join(root, 'pool/local.json'),
    JSON.stringify({
      machine: os.hostname(),
      host: 'localhost',
      ssh_user: os.userInfo().username,
      project: 'proof',
      platform: 'cli',
      slots,
    }),
  );
  const rows = slots.map(({ id, repo }) => ({
    slot: id,
    machine: os.hostname(),
    platform: 'cli',
    project: 'proof',
    ssh: 'LOCAL',
    dev: '-',
    devserver: '-',
    cdp: '-',
    fixtures: '0/1',
    branch: git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'),
    head_sha: git(repo, 'rev-parse', 'HEAD'),
    agent: 'idle',
    enabled: true,
    dispatchable: true,
    lifecycle: 'ready',
    phase: null,
    slot_epoch: 1,
    current_run_id: null,
    warm: false,
    ...fields[id],
  }));
  await writeFile(
    path.join(root, 'status.json'),
    JSON.stringify({ checked_at: new Date().toISOString(), slots: rows }),
  );
  // The gateway's file watcher does this; tests read right away.
  const { loadFleetStatus } = await import('../fleet/state.js');
  await loadFleetStatus(true);
}

export async function statusRow(slotId: string): Promise<Record<string, unknown>> {
  const status: { slots: Array<Record<string, unknown>> } = JSON.parse(
    await readFile(path.join(root, 'status.json'), 'utf8'),
  );
  const row = status.slots.find((item) => item.slot === slotId);
  if (!row) throw new Error(`No status row for ${slotId}`);
  return row;
}

/** The hold a failed recovery leaves (`recordWorkspaceRecoveryFailure`). */
export function failedRecovery(error: string): Record<string, unknown> {
  return {
    lifecycle: 'held',
    phase: 'occupied',
    held_reason: `Recovery verify: ${error}`,
    workspace_error: error,
    workspace_recovery: {
      id: `recovery-${error.length}`,
      identity: {
        epoch: 1,
        branch: 'main',
        headSha: '',
        dirtyFingerprint: '',
        currentRunId: null,
        cleanupRunId: null,
        handoffRunId: null,
        recoveryId: null,
      },
      completed: ['inspect', 'cleanup'],
      phase: 'verify',
      error,
    },
  };
}

export const parkedRefs = (repo: string): string =>
  git(repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/farmslot/');
