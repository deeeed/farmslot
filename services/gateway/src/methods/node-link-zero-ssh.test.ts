/**
 * A remote slot's whole lifecycle runs over its node link. A real node daemon serves the slot,
 * and logging stand-ins for ssh, scp and rsync come first on every PATH either side can use,
 * login shells included. The pool file says nothing about the node link: this is the default.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { SerializedPayload } from '../server/event-frame.js';

import type { BenchCleanupState } from './terminal-input-latency-harness.test-support.js';

const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
// The node and the CLI it runs know this machine by its real name; the gateway is elsewhere.
const MACHINE = os.hostname().split('.')[0]!.toLowerCase();
os.hostname = () => 'gateway.invalid';
syncBuiltinESMExports();
const SLOT = 'trap-slot';
const OFFLINE = { machine: 'offline-node', slot: 'offline-slot' };
const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fs-zero-ssh-')));
// The gateway's modules read their paths when they load, so these come before every import.
const statusPath = path.join(root, 'farm-status.json');
process.env.NODE_TEST_CONTEXT = '1';
process.env.FARMSLOT_HOME = path.join(root, 'home');
process.env.FARMSLOT_TEST_STATUS_FILE = statusPath;
const { fakeSshTools } = await import('../core/ssh-test-fixtures.js');
const { runTmux, startBenchRuntime, stopBenchRuntime } =
  await import('./terminal-input-latency-harness.test-support.js');
const trap = fakeSshTools();
const tmuxDir = await realpath(await mkdtemp('/tmp/fs-zero-ssh-'));
const socketDir = path.join(tmuxDir, `tmux-${process.getuid?.() ?? 0}`);
const repo = path.join(root, 'repo');
const project = path.join(root, 'projects/demo');
const userHome = path.join(root, 'user');

// A login shell may rebuild PATH, so its profile puts the stand-ins first again.
const trapFirst = `export PATH="${path.join(trap.root, 'bin')}:$PATH"`;
process.env.PATH = `${path.join(trap.root, 'bin')}:${process.env.PATH}`;
process.env.HOME = userHome;
const tmuxEnv: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: tmuxDir };
for (const name of ['TMUX', 'TMUX_PANE', 'ZDOTDIR', 'FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID'])
  delete tmuxEnv[name];
delete process.env.ZDOTDIR;
const state: BenchCleanupState = {
  ...{ tmuxSock: path.join(socketDir, 'default'), tmuxEnv, tmuxDir, root, cleaned: false },
};

/** Every call but git's own to an SSH remote, such as the gateway's update check. */
const sshCalls = () => trap.calls().filter((call) => !call.at(-1)?.startsWith('git-upload-pack '));

const events: unknown[] = [];
const emit = (event: string, payload: unknown) => void events.push([event, payload]);
const recent = () => JSON.stringify(events.slice(-12), null, 1);

/**
 * Stands in for the CLI installed on the node, which a development checkout cannot provide: it
 * writes the task's files where the request says and accepts any task it is asked to verify.
 */
const NODE_CLI = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2).filter((arg) => arg !== '--json');
let data = {};
if (args[1] === 'task-init') {
  const { task, template } = JSON.parse(fs.readFileSync(args[2], 'utf8'));
  for (const dir of ['inputs', 'artifacts'])
    fs.mkdirSync(task.taskDir + '/' + dir, { recursive: true });
  for (const [file, text] of [
    ['TASK.md', task.authored.taskMarkdown],
    ['mark', '#!/bin/sh'],
    ['inputs/handoff.json', JSON.stringify(task.authored.handoff)],
    ['inputs/worker-terminal-contract.json', JSON.stringify(task.terminalContract)],
    ['inputs/recipe-binding.json', '{}'],
    ['artifacts/harness-provenance.json', '{}'],
  ])
    fs.writeFileSync(task.taskDir + '/' + file, text);
  const { id, sourceId, sha256 } = template;
  const at = { flow: 'dev', platforms: ['cli'], labels: [], relativePath: 'worker/dev.md' };
  data = { executionTemplate: { id, sourceId, sha256, ...at } };
}
console.log(JSON.stringify({ status: 'ok', data }));
`;

/** Runs one lifecycle step and asserts that neither side started ssh, scp or rsync for it. */
async function withoutSsh<T>(run: () => Promise<T>): Promise<T> {
  const earlier = sshCalls().length;
  const result = await run().catch((error: unknown) => {
    throw new Error(`step failed: ${error}; calls: ${JSON.stringify(sshCalls())}\n${recent()}`, {
      cause: error,
    });
  });
  assert.deepEqual(sshCalls().slice(earlier), []);
  return result;
}

before(async () => {
  for (const dir of [
    'pool',
    'projects/demo/fixtures',
    'projects/demo/templates/worker',
    'runs',
    'home',
    'native',
    'user',
    'tasks',
  ])
    await mkdir(path.join(root, dir), { recursive: true });
  await mkdir(socketDir, { recursive: true, mode: 0o700 });
  for (const profile of ['.zprofile', '.zshrc', '.bash_profile', '.bashrc', '.profile'])
    await writeFile(path.join(userHome, profile), `${trapFirst}\n`);
  await mkdir(path.join(userHome, '.local/bin'), { recursive: true });
  await writeFile(path.join(userHome, '.local/bin/farmslot'), NODE_CLI, { mode: 0o755 });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      {
        cwd,
        stdio: 'pipe',
      },
    );
  const origin = path.join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'init', '-q', '-b', 'main', repo);
  await writeFile(path.join(repo, 'GUIDE.md'), 'upstream\n');
  // The scripted runner starts its checkout's CLI; this one works until it is stopped.
  await mkdir(path.join(repo, 'packages/cli/bin'), { recursive: true });
  await writeFile(path.join(repo, 'packages/cli/bin/farmslot.mjs'), 'setInterval(() => {}, 1e3);');
  await writeFile(path.join(repo, '.gitignore'), '.agent/\n.task/\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', '-u', 'origin', 'main');

  await writeFile(
    path.join(project, 'templates/worker/dev.md'),
    '---\nplatforms: [cli]\n---\n# Task\n\n- [ ] 1. Work.\n',
  );
  await writeFile(path.join(project, 'fixtures/note.md'), 'for {{SLOT_ID}}\n');
  await writeFile(
    path.join(project, 'project.json'),
    JSON.stringify({
      name: 'demo',
      default_branch: 'main',
      hooks: { post_merge_install: 'true' },
      prepare: {
        default: 'source',
        profiles: {
          source: { phases: ['git'] },
          fixtures: { phases: ['fixtures'] },
          install: { phases: ['deps'] },
        },
      },
      execution_templates: { sources: [] },
      worker_terminal: { flows: { dev: { complete: { report: 'artifacts/report.md' } } } },
      qa: {
        default_profile: 'smoke',
        profiles: [{ id: 'smoke', title: 'Smoke', template_id: 'qa/default' }],
      },
      paths: { runtime_dir: '.agent', artifact_dir: '.task' },
      fixtures: { templates: [{ src: 'note.md', dst: '.agent/note.md' }] },
    }),
  );
  // No node ever connects for the second machine.
  for (const [machine, id] of [
    [MACHINE, SLOT],
    [OFFLINE.machine, OFFLINE.slot],
  ])
    await writeFile(
      path.join(root, 'pool', `${machine}.json`),
      JSON.stringify({
        machine,
        host: 'node.invalid',
        ssh_user: 'nobody',
        project: 'demo',
        platform: 'cli',
        os: process.platform === 'darwin' ? 'darwin' : 'linux',
        slots: [{ id, enabled: true, mode: 'dispatch', repo, session: id }],
      }),
    );
  await writeFile(
    statusPath,
    JSON.stringify({
      slots: [
        {
          ...{ slot: SLOT, machine: MACHINE, project: 'demo', platform: 'cli' },
          ...{ slot_epoch: 1, status: 'ready', lifecycle: 'ready', phase: null },
        },
      ],
    }),
  );
  const { connectedNode } = await startBenchRuntime(state, MACHINE, [], statusPath);
  // Without this operation the gateway runs the node's CLI, as it does for an older node.
  connectedNode.nodeLink!.operations = connectedNode.nodeLink!.operations?.filter(
    (operation) => operation !== 'task.runtime',
  );
});

after(async () => {
  await stopBenchRuntime(state);
  trap.cleanup();
  // The gateway logs prepares and refreshes in its checkout.
  await rm(path.join(checkout, '.omx/logs', `prepare-${SLOT}`), { recursive: true, force: true });
  await rm(path.join(checkout, '.farm-cache/fixture-refresh', `${SLOT}-zero-ssh.log`), {
    force: true,
  });
});

test('the stand-ins catch a call from the gateway and from the node', async () => {
  const { loadSlotVars } = await import('../core/config.js');
  const { execOnSlot } = await import('../core/exec.js');
  execFileSync('ssh', ['from-gateway']);
  await execOnSlot(await loadSlotVars(SLOT), 'ssh from-node; scp from-node; rsync from-node');
  assert.deepEqual(sshCalls(), [
    ['ssh', 'from-gateway'],
    ['ssh', 'from-node'],
    ['scp', 'from-node'],
    ['rsync', 'from-node'],
  ]);
});

test('slot check', async () => {
  const { slotCheck } = await import('./slot/check.js');
  const { checks } = await withoutSsh(() => slotCheck({ slotId: SLOT }, emit));
  for (const name of ['node-link', 'repo'])
    assert.equal(checks.find((check) => check.name === name)?.status, 'pass', recent());
  assert.equal(checks[0]!.detail, `Connected via node-link to ${MACHINE}`);
});

test('program probe', async () => {
  const { probeRemotePath } = await import('../run-engine/remote-probes.js');
  assert.deepEqual(await withoutSsh(() => probeRemotePath(SLOT, 'native')), { ok: true });
});

test('an offline node fails its slot check and program probe', async () => {
  const { slotCheck } = await import('./slot/check.js');
  const { probeRemotePath } = await import('../run-engine/remote-probes.js');
  const { checks, slot } = await withoutSsh(() => slotCheck({ slotId: OFFLINE.slot }, emit));
  assert.deepEqual(
    checks.map(({ name, status }) => [name, status]),
    [['node-link', 'fail']],
  );
  assert.match(checks[0]!.detail ?? '', /^Node offline: .*deploy-node\.sh offline-node/u);
  assert.equal(slot.health.ssh, 'FAIL');
  await withoutSsh(() =>
    assert.rejects(probeRemotePath(OFFLINE.slot), { code: 'NODE_TRANSPORT_UNAVAILABLE' }),
  );
});

// Prepare waits on its tmux windows, so each phase is a test.
for (const prepareProfile of ['source', 'fixtures', 'install'])
  test(`slot prepare, ${prepareProfile}`, async () => {
    const { slotPrepare } = await import('./slot/prepare.js');
    const result = await withoutSsh(() => slotPrepare({ slotId: SLOT, prepareProfile }, emit));
    assert.equal(result.prepared, true);
  });

test('fixture sync', async () => {
  const { slotFixtureRefresh } = await import('./slot/fixtures.js');
  await writeFile(path.join(project, 'fixtures/note.md'), 'again for {{SLOT_ID}}\n');
  await withoutSsh(() => slotFixtureRefresh({ slotId: SLOT, requestId: 'zero-ssh' }, emit));
  assert.equal(await readFile(path.join(repo, '.agent/note.md'), 'utf8'), `again for ${SLOT}\n`);
});

test('dispatch', async () => {
  const { dispatchExecute } = await import('./dispatch/execute.js');
  const taskDir = path.join(root, 'tasks/dev/trap-1');
  await mkdir(taskDir, { recursive: true });
  const taskFile = path.join(taskDir, 'TASK.md');
  await writeFile(taskFile, '# Worker: dev\n\n- Task profile: dev\n**Runner:** scripted\n\nGo.\n');
  process.env.FARMSLOT_ENABLE_SCRIPTED_SCENARIOS = '1';
  const result = await withoutSsh(() =>
    dispatchExecute(
      {
        ...{ slotId: SLOT, taskFile, mode: 'validation', runner: 'scripted' },
        ...{ skipPrepare: true, force: true },
        scripted: { mode: 'scenario', scenario: 'success' },
      },
      emit,
    ),
  );
  assert.equal(result.dispatched, true);
  assert.ok(existsSync(path.join(repo, '.task/dev/trap-1/TASK.md')), 'the task reached the slot');
  assert.match(runTmux(state.tmuxSock, tmuxEnv, ['list-sessions']), new RegExp(`^${SLOT}:`, 'mu'));
});

/** Collects what a terminal shows until it matches. */
function screen() {
  let output = '';
  return {
    emit: (event: string, payload: unknown) => {
      if (event === 'terminal.data') output += JSON.parse((payload as SerializedPayload).json).data;
    },
    seen: async (pattern: RegExp) => {
      for (let i = 0; !pattern.test(output); i += 1) {
        assert.ok(i < 400, `no ${pattern}: ${JSON.stringify(output.slice(-2000))}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    },
  };
}

const slotTerminal = { slotId: SLOT, bareSession: true, interactive: true, cols: 80, rows: 24 };
const paneMode = (target: string) =>
  runTmux(state.tmuxSock, tmuxEnv, ['display-message', '-p', '-t', target, '#{pane_in_mode}']);

test('slot terminal attach, scroll, input and reinit', async () => {
  const terminal = await import('./terminal.js');
  const { unsubscribePty } = await import('../runtime/pty-stream.js');
  await withoutSsh(async () => {
    assert.deepEqual(await terminal.terminalReinit(slotTerminal), { reinitialized: true });
    runTmux(state.tmuxSock, tmuxEnv, ['new-window', '-t', SLOT, 'seq 1 200; exec cat']);
    const view = screen();
    const { key, ptyHandler } = await terminal.terminalSubscribe(slotTerminal, view.emit);
    try {
      await view.seen(/200/u);
      const scroll = { slotId: SLOT, bareSession: true, lines: 5 } as const;
      assert.deepEqual(await terminal.terminalScroll({ ...scroll, direction: 'up' }), {
        scrolled: true,
      });
      assert.equal(paneMode(SLOT), '1');
      // Typing leaves copy mode first.
      await terminal.terminalInput({ slotId: SLOT, bareSession: true, data: 'typed-over-link\r' });
      await view.seen(/typed-over-link/u);
      assert.equal(paneMode(SLOT), '0');
      assert.deepEqual(await terminal.terminalScroll({ ...scroll, direction: 'down' }), {
        scrolled: false,
      });
    } finally {
      unsubscribePty(key, ptyHandler!);
    }
  });
});

const workerRef = () => ({
  nodeId: MACHINE,
  session: SLOT,
  target: runTmux(state.tmuxSock, tmuxEnv, ['display-message', '-p', '-t', SLOT, '#{pane_id}']),
});

/** The node lists panes at most every 2 s, so a new one appears a little later. */
async function listed(worker: ReturnType<typeof workerRef>): Promise<void> {
  const { tmuxWorkerList } = await import('./tmux-workers.js');
  for (let i = 0; ; i += 1) {
    const { workers } = await tmuxWorkerList({ machine: worker.nodeId });
    if (workers.some(({ ref }) => ref.target === worker.target)) return;
    assert.ok(i < 100, `the node never listed ${worker.target}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('worker terminal attach and scroll', async () => {
  const { terminalWorkerScroll, terminalWorkerSubscribe, unsubscribeWorkerTerminalPty } =
    await import('./terminal-worker.js');
  await withoutSsh(async () => {
    const worker = workerRef();
    await listed(worker);
    const view = screen();
    const { key, ptyHandler } = await terminalWorkerSubscribe(
      { worker, cols: 80, rows: 24 },
      view.emit,
    );
    try {
      await view.seen(/typed-over-link/u);
      for (const [direction, mode] of [
        ['up', '1'],
        ['down', '0'],
      ] as const) {
        assert.deepEqual(await terminalWorkerScroll({ worker, direction, lines: 5 }), {
          scrolled: true,
        });
        assert.equal(paneMode(worker.target), mode);
      }
    } finally {
      unsubscribeWorkerTerminalPty(key, ptyHandler);
    }
  });
});

test('terminal reinit creates a missing session', async () => {
  const { terminalReinit } = await import('./terminal.js');
  runTmux(state.tmuxSock, tmuxEnv, ['kill-session', '-t', `=${SLOT}`]);
  await withoutSsh(() => terminalReinit(slotTerminal));
  runTmux(state.tmuxSock, tmuxEnv, ['has-session', '-t', `=${SLOT}`]);
});

test('an offline node fails terminal attach, reinit and scroll', async () => {
  const terminal = await import('./terminal.js');
  const { terminalWorkerScroll } = await import('./terminal-worker.js');
  const offline = { ...slotTerminal, slotId: OFFLINE.slot };
  const worker = { nodeId: OFFLINE.machine, session: OFFLINE.slot, target: '%1' };
  const scroll = { direction: 'up', lines: 5 } as const;
  await withoutSsh(async () => {
    for (const attempt of [
      () => terminal.terminalSubscribe(offline, () => undefined),
      () => terminal.terminalReinit(offline),
      () => terminal.terminalScroll({ ...offline, ...scroll }),
      () => terminalWorkerScroll({ worker, ...scroll }),
    ])
      await assert.rejects(attempt, { code: 'NODE_TRANSPORT_UNAVAILABLE' });
  });
});

test('teardown', async () => {
  const { slotRelease } = await import('./slot/release.js');
  const result = await withoutSsh(() => slotRelease({ slotId: SLOT }, emit));
  assert.deepEqual(result, { released: true });
});

// Last: the link stays off for this machine.
test('a connected node with its link turned off fails the program probe and terminal attach', async () => {
  const { slotCheck } = await import('./slot/check.js');
  const { probeRemotePath } = await import('../run-engine/remote-probes.js');
  const terminal = await import('./terminal.js');
  const { terminalWorkerScroll, terminalWorkerSubscribe } = await import('./terminal-worker.js');
  const { getLinkedPtyTarget } = await import('../runtime/pty-stream.js');
  const view = screen();
  const roleTerminal = { slotId: SLOT, interactive: true, cols: 80, rows: 24 };
  const opened = await withoutSsh(() => terminal.terminalSubscribe(roleTerminal, view.emit));
  assert.equal(opened.key, SLOT);
  await view.seen(/\x1b\[/u);
  const worker = workerRef();
  const size = { cols: 80, rows: 24 };
  const scroll = { direction: 'up', lines: 5 } as const;
  // Both terminals are open and scrolled when the link goes off.
  await withoutSsh(async () => {
    await listed(worker);
    await terminalWorkerSubscribe({ worker, ...size }, () => undefined);
    await terminalWorkerScroll({ worker, ...scroll });
    await terminal.terminalScroll({ slotId: SLOT, ...scroll });
  });
  assert.equal(paneMode(SLOT), '1');
  // What an open terminal checks before each step and each output it delivers.
  const authorities = [SLOT, `${worker.nodeId}:${worker.target}`].map(
    (key) => getLinkedPtyTarget(key)!.assertCurrent!,
  );
  for (const assertCurrent of authorities) await assertCurrent();
  const poolFile = path.join(root, 'pool', `${MACHINE}.json`);
  const pool = JSON.parse(await readFile(poolFile, 'utf8'));
  await writeFile(poolFile, JSON.stringify({ ...pool, env: { FARMSLOT_NODE_LINK_ENABLED: '0' } }));
  const { checks } = await withoutSsh(() => slotCheck({ slotId: SLOT }, emit));
  assert.equal(checks[0]!.status, 'pass');
  assert.equal(checks[0]!.detail, `Connected to ${MACHINE}, but node-link is off for it`);
  await withoutSsh(() => assert.rejects(probeRemotePath(SLOT), { code: 'NODE_LINK_DISABLED' }));
  await withoutSsh(async () => {
    for (const attempt of [
      () => terminal.terminalSubscribe(slotTerminal, () => undefined),
      () => terminal.terminalReinit(slotTerminal),
      () => terminal.terminalScroll({ slotId: SLOT, bareSession: true, ...scroll }),
      () => terminalWorkerSubscribe({ worker, ...size }, () => undefined),
      () => terminalWorkerScroll({ worker, ...scroll }),
      ...authorities.map((assertCurrent) => async () => assertCurrent()),
    ])
      await assert.rejects(attempt, { code: 'NODE_LINK_DISABLED' });
    // Nothing refused moved the scrolled pane.
    assert.equal(paneMode(SLOT), '1');
  });
});
