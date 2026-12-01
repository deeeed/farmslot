import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { createTerminalScroller } from './terminal-scroll.js';

const execFileAsync = promisify(execFile);

function fakeTmux() {
  const calls: string[][] = [];
  const inMode = new Map<string, boolean>();
  const scrollPos = new Map<string, number>();

  const run = async (args: string[]): Promise<string> => {
    calls.push([...args]);
    const [command, ...rest] = args;
    const pane = rest[rest.indexOf('-t') + 1]!;
    if (command === 'display-message') {
      return inMode.get(pane) ? '1\n' : '0\n';
    }
    if (command === 'copy-mode') {
      inMode.set(pane, true);
      scrollPos.set(pane, scrollPos.get(pane) ?? 0);
      return '';
    }
    if (command === 'send-keys') {
      assert.ok(rest.includes('-X'), 'scroll must only use send-keys -X');
      const countIdx = rest.indexOf('-N');
      assert.notEqual(countIdx, -1, 'scroll must pass -N <lines>');
      const count = Number(rest[countIdx + 1]);
      const action = rest.at(-1);
      if (action === 'scroll-up') {
        scrollPos.set(pane, (scrollPos.get(pane) ?? 0) + count);
        return '';
      }
      if (action === 'scroll-down') {
        if (!inMode.get(pane)) throw new Error('not in a mode');
        const next = Math.max(0, (scrollPos.get(pane) ?? 0) - count);
        scrollPos.set(pane, next);
        if (next === 0) inMode.set(pane, false);
        return '';
      }
    }
    throw new Error(`unexpected tmux command: ${args.join(' ')}`);
  };

  return { calls, inMode, scrollPos, run };
}

test('scroll up enters copy-mode -e once and uses send-keys -X -N scroll-up', async () => {
  const tmux = fakeTmux();
  const scroll = createTerminalScroller(tmux.run);

  assert.deepEqual(await scroll('%42', 'up', 5), { scrolled: true });
  assert.deepEqual(await scroll('%42', 'up', 3), { scrolled: true });

  assert.deepEqual(tmux.calls, [
    ['display-message', '-p', '-t', '%42', '#{pane_in_mode}'],
    ['copy-mode', '-e', '-t', '%42'],
    ['send-keys', '-t', '%42', '-X', '-N', '5', 'scroll-up'],
    ['display-message', '-p', '-t', '%42', '#{pane_in_mode}'],
    ['send-keys', '-t', '%42', '-X', '-N', '3', 'scroll-up'],
  ]);
  assert.equal(tmux.inMode.get('%42'), true);
  assert.equal(tmux.scrollPos.get('%42'), 8);
});

test('scroll down when not in copy-mode is a safe no-op', async () => {
  const tmux = fakeTmux();
  const scroll = createTerminalScroller(tmux.run);

  assert.deepEqual(await scroll('%42', 'down', 4), { scrolled: false });
  assert.deepEqual(tmux.calls, [['display-message', '-p', '-t', '%42', '#{pane_in_mode}']]);
  assert.equal(tmux.inMode.get('%42') ?? false, false);
});

test('scroll down while in copy-mode scrolls down and exits copy-mode at bottom', async () => {
  const tmux = fakeTmux();
  const scroll = createTerminalScroller(tmux.run);

  await scroll('%42', 'up', 6);
  assert.deepEqual(await scroll('%42', 'down', 6), { scrolled: true });
  assert.equal(tmux.inMode.get('%42'), false);
  // Subsequent scroll down at bottom is a no-op again.
  assert.deepEqual(await scroll('%42', 'down', 3), { scrolled: false });
});

test('concurrent scrolls on the same pane serialize so copy-mode is only entered once', async () => {
  const tmux = fakeTmux();
  let releaseCopyMode!: () => void;
  const holdCopyMode = new Promise<void>((resolve) => {
    releaseCopyMode = resolve;
  });
  const run = async (args: string[]) => {
    if (args[0] === 'copy-mode') await holdCopyMode;
    return tmux.run(args);
  };
  const scroll = createTerminalScroller(run);

  const first = scroll('%7', 'up', 4);
  const second = scroll('%7', 'up', 2);
  releaseCopyMode();
  assert.deepEqual(await Promise.all([first, second]), [{ scrolled: true }, { scrolled: true }]);

  const copyModeCalls = tmux.calls.filter((call) => call[0] === 'copy-mode');
  assert.equal(copyModeCalls.length, 1);
  assert.equal(tmux.scrollPos.get('%7'), 6);
});

test('rejects invalid pane targets, directions, and line counts before calling tmux', async () => {
  const tmux = fakeTmux();
  const scroll = createTerminalScroller(tmux.run);

  await assert.rejects(scroll('', 'up', 3), /valid tmux pane target/);
  await assert.rejects(scroll('pane\nname', 'up', 3), /valid tmux pane target/);
  await assert.rejects(scroll('%1', 'left', 3), /direction must be/);
  await assert.rejects(scroll('%1', 'up', 0), /lines must be an integer/);
  await assert.rejects(scroll('%1', 'up', 51), /lines must be an integer/);
  await assert.rejects(scroll('%1', 'up', 2.5), /lines must be an integer/);
  assert.equal(tmux.calls.length, 0);
});

test('scroll down tolerates copy-mode exiting concurrently between probe and send-keys -X', async () => {
  const run = async (args: string[]): Promise<string> => {
    if (args[0] === 'display-message') return '1\n';
    if (args[0] === 'send-keys') {
      const error = new Error('Command failed') as Error & { stderr?: string };
      error.stderr = 'not in a mode\n';
      throw error;
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  const scroll = createTerminalScroller(run);
  assert.deepEqual(await scroll('%9', 'down', 3), { scrolled: false });
});

// Real tmux only on the test runner's private server (scripts/quality/run-tsx-tests.mjs).
const tmuxSandbox =
  !process.env.TMUX &&
  process.env.TMUX_TMPDIR &&
  process.env.FARMSLOT_TMUX_SANDBOX ===
    `${process.env.TMUX_TMPDIR}/tmux-${process.getuid?.() ?? 0}/default`
    ? process.env.FARMSLOT_TMUX_SANDBOX
    : null;

test('real tmux scrolls copy-mode up and down with zero bytes delivered to foreground stdin', async (t) => {
  if (!tmuxSandbox) {
    t.skip('needs the test runner tmux sandbox (FARMSLOT_TMUX_SANDBOX)');
    return;
  }
  const tmux = async (args: string[]) =>
    (
      await execFileAsync('tmux', ['-S', tmuxSandbox, '-f', '/dev/null', ...args], {
        timeout: 3000,
      })
    ).stdout;
  try {
    await tmux(['-V']);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      t.skip('tmux is not installed');
      return;
    }
    throw error;
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'farmslot-tmux-scroll-'));
  const stdinCapturePath = path.join(tmpDir, 'stdin.bin');
  const session = `farmslot_scroll_${process.pid}_${Date.now()}`;
  const paneCmd =
    'i=1; while [ "$i" -le 80 ]; do echo "scroll-line-$i"; i=$((i+1)); done; printf "READY\\n"; exec cat > "$1"';

  let pane = '';
  for (let attempt = 1; !pane; attempt++) {
    try {
      pane = (
        await tmux([
          'new-session',
          '-d',
          '-x',
          '80',
          '-y',
          '24',
          '-P',
          '-F',
          '#{pane_id}',
          '-s',
          session,
          'sh',
          '-c',
          paneCmd,
          '_',
          stdinCapturePath,
        ])
      ).trim();
      await new Promise((resolve) => setTimeout(resolve, 80));
      await tmux(['has-session', '-t', session]);
    } catch (error) {
      pane = '';
      if (attempt === 3) throw error;
    }
  }

  try {
    // Wait until the pane has printed all 80 lines and entered `cat > stdin.bin`.
    for (let wait = 0; wait < 30; wait++) {
      const text = await tmux(['capture-pane', '-p', '-t', pane]);
      if (text.includes('READY')) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const scroll = createTerminalScroller(tmux);

    // 1. Scroll down at live prompt is a no-op.
    assert.deepEqual(await scroll(pane, 'down', 5), { scrolled: false });
    assert.equal(
      (await tmux(['display-message', '-p', '-t', pane, '#{pane_in_mode}'])).trim(),
      '0',
    );

    // 2. Scroll up enters copy-mode -e and moves up in scrollback.
    assert.deepEqual(await scroll(pane, 'up', 10), { scrolled: true });
    assert.equal(
      (await tmux(['display-message', '-p', '-t', pane, '#{pane_in_mode}'])).trim(),
      '1',
    );
    const posAfterFirstUp = Number(
      (await tmux(['display-message', '-p', '-t', pane, '#{scroll_position}'])).trim(),
    );
    assert.ok(posAfterFirstUp >= 10, `expected scroll_position >= 10, got ${posAfterFirstUp}`);

    // 3. Second scroll up moves further up while staying in copy-mode.
    assert.deepEqual(await scroll(pane, 'up', 5), { scrolled: true });
    const posAfterSecondUp = Number(
      (await tmux(['display-message', '-p', '-t', pane, '#{scroll_position}'])).trim(),
    );
    assert.ok(
      posAfterSecondUp > posAfterFirstUp,
      `expected scroll_position (${posAfterSecondUp}) > ${posAfterFirstUp}`,
    );

    // 4. Scroll down back to the bottom exits copy-mode cleanly because of `-e`.
    assert.deepEqual(await scroll(pane, 'down', 25), { scrolled: true });
    assert.equal(
      (await tmux(['display-message', '-p', '-t', pane, '#{pane_in_mode}'])).trim(),
      '0',
    );

    // 5. Scroll down again at live prompt is still a no-op.
    assert.deepEqual(await scroll(pane, 'down', 5), { scrolled: false });
    assert.equal(
      (await tmux(['display-message', '-p', '-t', pane, '#{pane_in_mode}'])).trim(),
      '0',
    );

    // 6. CRITICAL SAFETY INVARIANT: zero bytes were ever injected into the foreground app's stdin!
    await new Promise((resolve) => setTimeout(resolve, 50));
    const stdinBytes = readFileSync(stdinCapturePath);
    assert.equal(
      stdinBytes.length,
      0,
      `expected 0 bytes on foreground stdin, received ${JSON.stringify(stdinBytes.toString('utf8'))}`,
    );
  } finally {
    await tmux(['kill-session', '-t', session]).catch(() => {});
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
