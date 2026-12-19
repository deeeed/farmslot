import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { readPaneSignals } from './tmux.js';
import { PANE_FIELD_SEPARATOR, PANE_FORMAT, parseTmuxPaneList } from './tmux-pane-list.js';

// Real tmux only on the test runner's private server (scripts/quality/run-tsx-tests.mjs):
// no $TMUX, and plain `tmux` (from the code under test) resolving to that socket.
const tmuxSandbox =
  !process.env.TMUX &&
  process.env.TMUX_TMPDIR &&
  process.env.FARMSLOT_TMUX_SANDBOX ===
    `${process.env.TMUX_TMPDIR}/tmux-${process.getuid?.() ?? 0}/default`
    ? process.env.FARMSLOT_TMUX_SANDBOX
    : null;

const execFileAsync = promisify(execFile);
const sep = PANE_FIELD_SEPARATOR;

test('parseTmuxPaneList parses all pane identity and metadata fields', () => {
  const stdout = [
    [
      'omx-session',
      '2',
      'worker',
      '1',
      '%12',
      '1',
      '120',
      '42',
      'codex',
      '/Users/example/dev/farmslot',
      'codex',
      '4242',
    ].join(sep),
  ].join('\n');

  assert.deepEqual(parseTmuxPaneList(stdout), [
    {
      session: 'omx-session',
      window: '2',
      windowName: 'worker',
      pane: '1',
      paneId: '%12',
      target: '%12',
      active: true,
      width: 120,
      height: 42,
      title: 'codex',
      cwd: '/Users/example/dev/farmslot',
      command: 'codex',
      pid: 4242,
    },
  ]);
});

test('parseTmuxPaneList falls back to session window pane target when pane id is absent', () => {
  const stdout = ['shell', '0', 'zsh', '3', '', '0', '', '', '', '', 'zsh', ''].join(sep);

  assert.deepEqual(parseTmuxPaneList(stdout), [
    {
      session: 'shell',
      window: '0',
      windowName: 'zsh',
      pane: '3',
      target: 'shell:0.3',
      active: false,
      command: 'zsh',
    },
  ]);
});

test('parseTmuxPaneList parses real tmux list-panes output with the production format', async (t) => {
  if (!tmuxSandbox) {
    t.skip('needs the test runner tmux sandbox (FARMSLOT_TMUX_SANDBOX)');
    return;
  }
  try {
    await execFileAsync('tmux', ['-S', tmuxSandbox!, '-V'], { timeout: 2000 });
  } catch (error) {
    // This test is a live contract check for machines with tmux installed. CI or
    // package-only environments without tmux still run the pure parser tests.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      t.skip('tmux is not installed');
      return;
    }
    throw error;
  }

  const session = `farmslot_parser_smoke_${process.pid}_${Date.now()}`;
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'farmslot_parser_cwd_with_underscores_'));
  const resolvedCwd = await realpath(cwd);

  await execFileAsync('tmux', [
    '-S',
    tmuxSandbox!,
    'new-session',
    '-d',
    '-s',
    session,
    '-c',
    cwd,
    'bash',
    '--noprofile',
    '--norc',
  ]);
  try {
    const { stdout } = await execFileAsync(
      'tmux',
      ['-S', tmuxSandbox!, 'list-panes', '-t', session, '-F', PANE_FORMAT],
      { timeout: 2000 },
    );
    assert.match(stdout, /<<<FARMSLOT_TMUX_FIELD>>>/);
    const panes = parseTmuxPaneList(stdout);
    assert.equal(panes.length, 1);
    assert.equal(panes[0].session, session);
    assert.match(panes[0].window, /^\d+$/);
    assert.match(panes[0].pane, /^\d+$/);
    assert.match(panes[0].paneId ?? '', /^%\d+$/);
    assert.equal(panes[0].cwd, resolvedCwd);
    assert.equal(panes[0].command, 'bash');
    assert.equal(panes[0].target, panes[0].paneId);
    assert.equal(panes[0].dead, undefined);

    // A kept pane whose process ended is reported dead, from tmux's own flag.
    const tmux = (...args: string[]) =>
      execFileAsync('tmux', ['-S', tmuxSandbox!, ...args], { timeout: 2000 });
    await tmux('set-option', '-t', session, 'remain-on-exit', 'on');
    await tmux('respawn-pane', '-k', '-t', session, 'true');
    const deadline = Date.now() + 2000;
    let dead: boolean | undefined;
    while (!dead && Date.now() < deadline) {
      const listed = await tmux('list-panes', '-t', session, '-F', PANE_FORMAT);
      dead = parseTmuxPaneList(listed.stdout)[0].dead;
      if (!dead) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(dead, true);
  } finally {
    await execFileAsync('tmux', ['-S', tmuxSandbox!, 'kill-session', '-t', session], {
      timeout: 2000,
    });
  }
});

test('parseTmuxPaneList surfaces malformed rows', () => {
  assert.throws(
    () => parseTmuxPaneList('session_1__1_%2_1_108_66_title_/tmp_zsh_88379'),
    /malformed row: expected 12 fields, got 1/,
  );
});

test('readPaneSignals reads hook statusline and task signals from pane cwd', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'farmslot-tmux-signals-'));
  await mkdir(path.join(dir, '.observability'));
  await writeFile(
    path.join(dir, '.observability', 'hooks.jsonl'),
    JSON.stringify({ hook_event_name: 'Stop', observed_at: 1779411227 }) + '\n',
  );
  await writeFile(
    path.join(dir, '.observability', 'statusline.json'),
    JSON.stringify({ busy: false, model: 'sonnet', ctxPct: 42, mtime: 1779411228 }),
  );
  await writeFile(
    path.join(dir, 'SIGNAL.json'),
    JSON.stringify({ phase: 'validate', status: 'running', timestamp: 1779411229000 }),
  );

  assert.deepEqual(await readPaneSignals(dir), {
    hook: { event: 'Stop', label: 'hook Stop', observedAt: 1779411227000 },
    statusline: {
      label: 'idle · sonnet · ctx 42%',
      observedAt: 1779411228000,
      busy: false,
      model: 'sonnet',
      ctxPct: 42,
    },
    taskFile: {
      label: 'validate · running',
      observedAt: 1779411229000,
      status: 'running',
      phase: 'validate',
    },
  });
});

test('readPaneSignals uses external configured observations without a checkout alias', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'node-external-pane-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'product');
  const runtime = path.join(root, 'runner-runtime');
  await mkdir(repo);
  await mkdir(path.join(runtime, '.observability'), { recursive: true });
  await writeFile(path.join(runtime, '.observability/install.json'), '{}');
  await writeFile(
    path.join(runtime, '.observability/statusline.json'),
    JSON.stringify({ busy: false, ctxPct: 42, model: 'fixture' }),
  );
  const signals = await readPaneSignals(repo, runtime);
  assert.equal(signals?.statusline?.ctxPct, 42);
  assert.equal(signals?.statusline?.busy, false);
});

test('a pane with a deleted cwd does not break the node signal inventory', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'node-deleted-pane-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = process.env.FARMSLOT_POOL_DIR;
  try {
    process.env.FARMSLOT_POOL_DIR = root;
    assert.equal(await readPaneSignals(path.join(root, 'deleted-checkout')), undefined);
  } finally {
    if (previous === undefined) delete process.env.FARMSLOT_POOL_DIR;
    else process.env.FARMSLOT_POOL_DIR = previous;
  }
});
