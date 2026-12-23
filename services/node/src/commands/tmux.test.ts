import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { readPaneSignals, resolveRunnerRuntimePath } from './tmux.js';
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
  t.after(() => rm(cwd, { recursive: true, force: true }));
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
    assert.equal(panes[0].dead, false);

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

test('readPaneSignals reads hook statusline and task signals from pane cwd', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'farmslot-tmux-signals-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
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

/**
 * A layout-2 farm home whose one slot checkout keeps its hooks in `runtime_dir` of project `real`.
 * tmux.ts resolves the home when it loads, so each fixture loads its own copy of the module.
 */
async function slotRuntimeFixture(
  t: TestContext,
  projects: { pool: string; slot?: string; configs: Record<string, object> },
): Promise<() => ReturnType<typeof readPaneSignals>> {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'node-slot-runtime-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const repo = path.join(home, 'work/product');
  const observability = path.join(
    home,
    'work/.farmslot-runtime/product/temp/recipe/runtime/.observability',
  );
  await mkdir(repo, { recursive: true });
  await mkdir(path.join(home, 'config'));
  await mkdir(path.join(home, 'pool'));
  await mkdir(observability, { recursive: true });
  await writeFile(path.join(home, 'config/instance.json'), '{"layout":2}');
  await symlink(path.resolve(import.meta.dirname, '../../../../scripts'), `${home}/scripts`);
  await writeFile(path.join(observability, 'install.json'), '{}');
  await writeFile(
    path.join(observability, 'hooks.jsonl'),
    JSON.stringify({ hook_event_name: 'PostToolUse', observed_at: 1779411227 }) + '\n',
  );
  await writeFile(
    path.join(home, 'pool/fixture.json'),
    JSON.stringify({
      machine: 'fixture',
      host: 'localhost',
      project: projects.pool,
      slots: [{ id: 'mm-1', session: 'mm-1', repo, project: projects.slot }],
    }),
  );
  for (const [name, config] of Object.entries(projects.configs)) {
    await mkdir(path.join(home, 'projects', name), { recursive: true });
    await writeFile(path.join(home, 'projects', name, 'project.json'), JSON.stringify(config));
  }
  const previous = { ...process.env };
  t.after(() => {
    process.env = previous;
  });
  process.env = { ...previous, FARMSLOT_HOME: home, FARMSLOT_POOL_DIR: path.join(home, 'pool') };
  const fresh: { readPaneSignals: typeof readPaneSignals } = await import(
    `./tmux.js?home=${path.basename(home)}`
  );
  return () => fresh.readPaneSignals(repo);
}

const RUNTIME_PATHS = { paths: { runtime_dir: 'temp/recipe/runtime' } };

test('readPaneSignals finds hooks through a project.json larger than 64 KiB', async (t) => {
  const read = await slotRuntimeFixture(t, {
    pool: 'real',
    configs: { real: { ...RUNTIME_PATHS, padding: 'x'.repeat(80 * 1024) } },
  });
  assert.equal((await read())?.hook?.event, 'PostToolUse');
});

test('readPaneSignals refuses a project.json over 1 MiB instead of reading part of it', async (t) => {
  const read = await slotRuntimeFixture(t, {
    pool: 'real',
    configs: { real: { ...RUNTIME_PATHS, padding: 'x'.repeat(1024 * 1024) } },
  });
  assert.equal(await read(), undefined);
});

test('readPaneSignals uses the pool project when the slot project is empty', async (t) => {
  const read = await slotRuntimeFixture(t, {
    pool: 'real',
    slot: '',
    configs: { real: RUNTIME_PATHS },
  });
  assert.equal((await read())?.hook?.event, 'PostToolUse');
});

test('readPaneSignals prefers the slot project over the pool project', async (t) => {
  const read = await slotRuntimeFixture(t, {
    pool: 'other',
    slot: 'real',
    configs: { other: { paths: { runtime_dir: 'elsewhere' } }, real: RUNTIME_PATHS },
  });
  assert.equal((await read())?.hook?.event, 'PostToolUse');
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

test('resolveRunnerRuntimePath resolves bundled Layout-2 scripts when pool lives outside code/node', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'node-tmux-layout2-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Layout 2: FARMSLOT_HOME/{config,pool,projects} beside FARMSLOT_HOME/code/node/{dist,scripts}.
  const home = path.join(root, 'fleet-child');
  const codeNode = path.join(home, 'code/node');
  const bundledScript = path.join(codeNode, 'scripts/lib/runner-runtime.cjs');
  await mkdir(path.join(home, 'config'), { recursive: true });
  await mkdir(path.join(home, 'pool'), { recursive: true });
  await mkdir(path.join(codeNode, 'dist/commands'), { recursive: true });
  await mkdir(path.dirname(bundledScript), { recursive: true });
  await writeFile(path.join(home, 'config/instance.json'), '{"layout":2}\n');
  await writeFile(
    path.join(codeNode, 'package.json'),
    JSON.stringify({ name: '@farmslot/node-standalone' }),
  );
  await writeFile(bundledScript, 'module.exports = { runnerRuntimeDir: (r) => r };\n');

  const deployedModuleUrl = pathToFileURL(path.join(codeNode, 'dist/commands/tmux.js')).href;
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = home;
  try {
    assert.equal(resolveRunnerRuntimePath(deployedModuleUrl), bundledScript);
  } finally {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
  }

  // Monorepo checkout fallback: no services/node/scripts/, resolves under repo root.
  const checkout = path.join(root, 'checkout');
  const checkoutNode = path.join(checkout, 'services/node');
  const checkoutScript = path.join(checkout, 'scripts/lib/runner-runtime.cjs');
  await mkdir(path.join(checkoutNode, 'src/commands'), { recursive: true });
  await mkdir(path.dirname(checkoutScript), { recursive: true });
  await writeFile(
    path.join(checkoutNode, 'package.json'),
    JSON.stringify({ name: '@farmslot/node' }),
  );
  await writeFile(checkoutScript, 'module.exports = { runnerRuntimeDir: (r) => r };\n');
  const checkoutModuleUrl = pathToFileURL(path.join(checkoutNode, 'src/commands/tmux.ts')).href;
  assert.equal(resolveRunnerRuntimePath(checkoutModuleUrl, checkout), checkoutScript);
});
