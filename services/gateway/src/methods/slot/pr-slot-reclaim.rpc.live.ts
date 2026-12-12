// Opt-in authenticated RPC proof: a finished PR run's slot is reclaimed with real Git, a real
// parked-work program and a real release. tmux answers one idle shell pane per slot; no model turn.
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { Run } from '@farmslot/protocol';

import { createNativeProofFixture } from '../../runtime/native-proof-fixture.live-support.js';

const source = fileURLToPath(new URL('../../../../../', import.meta.url));
const SLOTS = ['pr-clean', 'pr-unpushed', 'pr-held', 'pr-owned'] as const;

test('a finished PR run slot is reclaimed, parked and recoverable without a loop', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pr-slot-reclaim-'));
  let fixtureOwnsRoot = false;
  t.after(() => (fixtureOwnsRoot ? undefined : rm(root, { recursive: true, force: true })));
  for (const key of Object.keys(process.env))
    if (/^(FARMSLOT_|GIT_CONFIG|TMUX)/.test(key)) delete process.env[key];
  Object.assign(process.env, {
    NODE_TEST_CONTEXT: '1',
    FARMSLOT_HOME: path.join(root, 'home'),
    FARMSLOT_ROOT: root,
    FARMSLOT_POOL_DIR: path.join(root, 'pool'),
    FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
    FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
    FARMSLOT_NATIVE_STATE_DIR: path.join(root, 'native'),
    FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  });
  for (const dir of ['home', 'pool', 'projects/proof'])
    await mkdir(path.join(root, dir), { recursive: true });
  for (const name of [
    'scripts',
    'packages',
    'services',
    'node_modules',
    'schemas',
    'package.json',
    'CLAUDE.md',
  ])
    await symlink(path.join(source, name), path.join(root, name));

  // Each slot's tmux session shows one pane: an idle shell with no runner under it. Every other
  // tmux command answers "no server"; Git and the process snapshot run for real.
  // It waits on our stdin, so it exits with this process even when a timeout kills it.
  const idleShell: ChildProcess = spawn('sh', ['-c', 'read _'], {
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  t.after(() => idleShell.kill());
  const { TMUX_FIELD_SEPARATOR } = await import('../../core/tmux-fields.js');
  const execution = await import('../../core/exec.js');
  const execOnSlot: typeof execution.execOnSlot = async (...args) => {
    if (!/\btmux\b/.test(args[1])) return execution.execOnSlot(...args);
    if (!args[1].includes('list-panes -a')) return { exitCode: 1, stdout: '', stderr: '' };
    const fields = args[1].includes('#{window_active}')
      ? ['1', `${idleShell.pid}`]
      : [`${idleShell.pid}`];
    const stdout = SLOTS.map((slot) => [slot, ...fields].join(TMUX_FIELD_SEPARATOR)).join('\n');
    return { exitCode: 0, stdout, stderr: '' };
  };
  mock.module('../../core/exec.js', { namedExports: { ...execution, execOnSlot } });
  const coreModule = await import('../../core/index.js');
  mock.module('../../core/index.js', { namedExports: { ...coreModule, execOnSlot } });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  const configure = (repo: string) => {
    git(repo, 'config', 'user.name', 'Fixture');
    git(repo, 'config', 'user.email', 'fixture@example.invalid');
    git(repo, 'config', 'commit.gpgsign', 'false');
    git(repo, 'config', 'core.hooksPath', '/dev/null');
  };
  const commit = async (repo: string, file: string, message: string) => {
    await writeFile(path.join(repo, file), `${message}\n`);
    git(repo, 'add', file);
    git(repo, 'commit', '-qm', message);
    return git(repo, 'rev-parse', 'HEAD');
  };
  const seed = path.join(root, 'seed');
  const remote = path.join(root, 'remote.git');
  await mkdir(seed);
  git(seed, 'init', '-q', '-b', 'main');
  configure(seed);
  await commit(seed, 'base.txt', 'test: baseline');
  execFileSync('git', ['clone', '--bare', '-q', seed, remote]);
  git(seed, 'remote', 'add', 'origin', remote);

  // Each PR branch: the run dispatched at `baseline`, then rebased onto a newer main and pushed,
  // so the baseline is no longer an ancestor of the pushed head.
  const prs: Record<string, { repo: string; branch: string; baseline: string; head: string }> = {};
  for (const [index, slot] of SLOTS.entries()) {
    const repo = path.join(root, slot);
    execFileSync('git', ['clone', '-q', remote, repo]);
    configure(repo);
    const branch = `pr-${210 + index}`;
    git(repo, 'checkout', '-qb', branch);
    const baseline = await commit(repo, `${slot}.txt`, `feat: ${slot} first push`);
    git(repo, 'push', '-q', '-u', 'origin', branch);
    await commit(seed, `main-${slot}.txt`, `chore: main moves under ${slot}`);
    git(seed, 'push', '-q', 'origin', 'main');
    git(repo, 'fetch', '-q', 'origin');
    git(repo, 'rebase', '-q', 'origin/main');
    await commit(repo, `${slot}-review.txt`, `fix: ${slot} review follow-up`);
    git(repo, 'push', '-q', '--force', 'origin', branch);
    prs[slot] = { repo, branch, baseline, head: git(repo, 'rev-parse', 'HEAD') };
  }
  // Work the run left unpushed on top of its pushed branch.
  const unpushed = await commit(prs['pr-unpushed']!.repo, 'local.txt', 'wip: unpushed');
  for (const slot of SLOTS) {
    const { repo, baseline } = prs[slot]!;
    const ancestry = spawnSync('git', [
      '-C',
      repo,
      'merge-base',
      '--is-ancestor',
      baseline,
      'HEAD',
    ]);
    assert.equal(ancestry.status, 1, `${slot}: the rebase leaves the dispatch baseline behind`);
  }

  await writeFile(
    path.join(root, 'projects/proof/project.json'),
    JSON.stringify({ name: 'proof', default_branch: 'main', hooks: {} }),
  );
  await writeFile(
    path.join(root, 'pool/local.json'),
    JSON.stringify({
      machine: os.hostname(),
      host: 'localhost',
      ssh_user: os.userInfo().username,
      project: 'proof',
      platform: 'cli',
      slots: SLOTS.map((slot) => ({ id: slot, repo: prs[slot]!.repo, session: slot })),
    }),
  );
  const row = (slot: string, fields: Record<string, unknown>) => ({
    slot,
    machine: os.hostname(),
    platform: 'cli',
    project: 'proof',
    ssh: 'LOCAL',
    dev: '-',
    devserver: '-',
    cdp: '-',
    fixtures: 'not-required',
    branch: prs[slot]!.branch,
    head_sha: git(prs[slot]!.repo, 'rev-parse', 'HEAD'),
    enabled: true,
    dispatchable: true,
    slot_epoch: 3,
    current_run_id: null,
    warm: false,
    agent: 'idle',
    lifecycle: 'ready',
    phase: null,
    ...fields,
  });
  await writeFile(
    path.join(root, 'status.json'),
    JSON.stringify({
      checked_at: new Date().toISOString(),
      slots: [
        row('pr-clean', {}),
        // The finished run's worker left `working` behind; its pane is an idle shell now.
        row('pr-unpushed', { agent: 'working' }),
        // The ticket's stuck slot: an earlier automatic return failed and left it held.
        row('pr-held', {
          agent: 'working',
          lifecycle: 'held',
          phase: 'occupied',
          held_reason:
            "Recovery cleanup: Slot pr-held holds work that is not run old-run's own branch commits; nothing was parked or reset.",
          workspace_recovery: {
            id: 'failed-recovery',
            identity: {
              epoch: 3,
              currentRunId: null,
              cleanupRunId: null,
              handoffRunId: null,
              branch: prs['pr-held']!.branch,
              headSha: prs['pr-held']!.head,
              dirtyFingerprint: 'f'.repeat(64),
              recoveryId: 'failed-recovery',
            },
            completed: ['inspect'],
            phase: 'cleanup',
            error: 'holds work that is not run old-run own branch commits',
          },
        }),
        row('pr-owned', {}),
      ],
    }),
  );

  await import('../../runtime/mock-pty.test-support.js');
  const fixture = await createNativeProofFixture(t, root);
  fixtureOwnsRoot = true;
  const connection = await fixture.client.connect();
  t.after(() => connection.close());
  const call = <T>(method: string, params?: unknown) =>
    connection.call<T>(method, params, { timeoutMs: 300_000 });
  const store = await import('../../runs/store.js');
  const core = await import('../../core/index.js');
  const finishedRun = (slot: string, headSha: string): Run => {
    const created = store.createRun({
      project: 'proof',
      flowType: 'pr-complete',
      ticketOrPr: `example-org/proof#${prs[slot]!.branch.slice(3)}`,
      slotId: slot,
    });
    store.updateRun(created.id, {
      status: 'done',
      completedAt: new Date().toISOString(),
      branch: prs[slot]!.branch,
      worktreeHeadAtDispatch: prs[slot]!.baseline,
      releasedCheckout: {
        slotId: slot,
        branch: prs[slot]!.branch,
        headSha,
        at: new Date().toISOString(),
      },
    });
    return store.getRun(created.id)!;
  };
  const parkedRefs = (repo: string) =>
    git(repo, 'for-each-ref', '--format=%(objectname) %(refname)', 'refs/farmslot/parked/');
  const assertIdle = async (slot: string) => {
    const current = await core.readSlotRow(slot);
    assert.equal(current?.lifecycle, 'ready', JSON.stringify(current));
    assert.equal(current?.agent, 'idle');
    assert.equal(current?.workspace_recovery ?? null, null);
    assert.equal(git(prs[slot]!.repo, 'branch', '--show-current'), 'main');
    assert.equal(
      git(prs[slot]!.repo, 'rev-parse', 'HEAD'),
      git(prs[slot]!.repo, 'rev-parse', 'origin/main'),
    );
  };

  await t.test(
    'a clean slot equal to its pushed upstream returns to idle with a parked ref',
    async () => {
      const clean = finishedRun('pr-clean', prs['pr-clean']!.head);
      await call('run.archive', { runId: clean.id });
      const after = await store.getRunWithArchived(clean.id);
      assert.equal(after?.slotTeardownSkipped, undefined, after?.slotTeardownSkipped);
      await assertIdle('pr-clean');
      assert.match(parkedRefs(prs['pr-clean']!.repo), new RegExp(prs['pr-clean']!.head));
      console.log('PROOF clean-pushed-slot-reclaimed');
    },
  );

  await t.test('stale working state is cleared and unpushed work is parked, not lost', async () => {
    const local = finishedRun('pr-unpushed', unpushed);
    await call('run.archive', { runId: local.id });
    const after = await store.getRunWithArchived(local.id);
    assert.equal(after?.slotTeardownSkipped, undefined, after?.slotTeardownSkipped);
    await assertIdle('pr-unpushed');
    assert.match(parkedRefs(prs['pr-unpushed']!.repo), new RegExp(unpushed));
    git(prs['pr-unpushed']!.repo, 'cat-file', '-e', `${unpushed}^{commit}`);
    console.log('PROOF stale-working-cleared unpushed-work-parked');
  });

  await t.test('release names the one recovery command, and that command succeeds', async () => {
    await assert.rejects(
      call('slot.release', { slotId: 'pr-held' }),
      /`farmslot slot refresh pr-held --recover`/,
    );
    const recovered = await call<{ refreshed: boolean; detail?: string }>('slot.refresh', {
      slotId: 'pr-held',
      release: true,
      recover: true,
      mode: 'safe',
    });
    assert.equal(recovered.refreshed, true, recovered.detail);
    await assertIdle('pr-held');
    assert.match(parkedRefs(prs['pr-held']!.repo), new RegExp(prs['pr-held']!.head));
    console.log('PROOF held-slot-recovered-without-loop');
  });

  // A failed run claimed the slot again on a gateway restart and its teardown was skipped, so it
  // stayed both current and cleanup owner of a slot whose recovery was pending.
  await t.test('recovery takes over a failed run cleanup and the run archives', async () => {
    const failed = store.createRun({
      project: 'proof',
      flowType: 'pr-complete',
      ticketOrPr: `example-org/proof#${prs['pr-owned']!.branch.slice(3)}`,
      slotId: 'pr-owned',
    });
    store.updateRun(failed.id, { status: 'failed', completedAt: new Date().toISOString() });
    await core.updateSlotStatus('pr-owned', {
      agent: 'working',
      lifecycle: 'busy',
      phase: 'working',
      current_run_id: failed.id,
      cleanup_run_id: failed.id,
      workspace_recovery: {
        id: 'owned-recovery',
        identity: {
          epoch: 3,
          currentRunId: null,
          cleanupRunId: null,
          handoffRunId: null,
          branch: prs['pr-owned']!.branch,
          headSha: prs['pr-owned']!.head,
          dirtyFingerprint: 'f'.repeat(64),
          recoveryId: 'owned-recovery',
        },
        completed: ['inspect'],
        phase: 'cleanup',
        error: 'holds work that is not run old-run own branch commits',
      },
    });
    await assert.rejects(
      call('slot.release', { slotId: 'pr-owned' }),
      /`farmslot slot refresh pr-owned --recover`/,
    );
    const recovered = await call<{ refreshed: boolean; detail?: string }>('slot.refresh', {
      slotId: 'pr-owned',
      release: true,
      recover: true,
      mode: 'safe',
    });
    assert.equal(recovered.refreshed, true, recovered.detail);
    await assertIdle('pr-owned');
    const owners = await core.readSlotRow('pr-owned');
    assert.equal(owners?.current_run_id ?? null, null);
    assert.equal(owners?.cleanup_run_id ?? null, null);
    assert.match(parkedRefs(prs['pr-owned']!.repo), new RegExp(prs['pr-owned']!.head));
    await call('run.archive', { runId: failed.id });
    assert.ok((await store.getRunWithArchived(failed.id))?.archivedAt);
    console.log('PROOF failed-owner-slot-recovered run-archived');
  });

  const status = JSON.parse(await readFile(path.join(root, 'status.json'), 'utf8'));
  console.log(
    'PROOF rows',
    JSON.stringify(
      status.slots.map((slot: Record<string, unknown>) => ({
        slot: slot.slot,
        lifecycle: slot.lifecycle,
        agent: slot.agent,
        branch: slot.branch,
      })),
    ),
  );
});
