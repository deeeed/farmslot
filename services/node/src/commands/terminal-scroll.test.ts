import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import {
  createTerminalInputWriter,
  exitCopyModeIfActive,
  writeLiteralTerminalInput,
} from './terminal-input.js';
import { createTerminalScroller } from './terminal-scroll.js';

const execFileAsync = promisify(execFile);

function fakeTmux(aliasToPane: Record<string, string> = {}) {
  const calls: string[][] = [];
  const inMode = new Map<string, boolean>();
  const scrollPos = new Map<string, number>();

  const run = async (args: string[]): Promise<string> => {
    calls.push([...args]);
    const [command, ...rest] = args;
    const target = rest[rest.indexOf('-t') + 1]!;
    const pane = aliasToPane[target] ?? target;
    if (command === 'display-message') {
      const format = rest.at(-1);
      if (format === '#{pane_id}') return `${pane}\n`;
      if (format === '#{pane_in_mode}') return inMode.get(pane) ? '1\n' : '0\n';
      if (format === '#{pane_id}\t#{pane_in_mode}') {
        return `${pane}\t${inMode.get(pane) ? '1' : '0'}\n`;
      }
      throw new Error(`unexpected display-message format: ${format}`);
    }
    if (command === 'copy-mode') {
      assert.match(target, /^%\d+$/, 'copy-mode must target resolved pane_id');
      inMode.set(target, true);
      scrollPos.set(target, scrollPos.get(target) ?? 0);
      return '';
    }
    if (command === 'send-keys') {
      assert.match(target, /^%\d+$/, 'send-keys -X must target resolved pane_id');
      assert.ok(rest.includes('-X'), 'scroll/cancel must only use send-keys -X');
      const action = rest.at(-1);
      if (action === 'cancel') {
        if (!inMode.get(target)) throw new Error('not in a mode');
        inMode.set(target, false);
        scrollPos.set(target, 0);
        return '';
      }
      const countIdx = rest.indexOf('-N');
      assert.notEqual(countIdx, -1, 'scroll must pass -N <lines>');
      const count = Number(rest[countIdx + 1]);
      if (action === 'scroll-up') {
        scrollPos.set(target, (scrollPos.get(target) ?? 0) + count);
        return '';
      }
      if (action === 'scroll-down') {
        if (!inMode.get(target)) throw new Error('not in a mode');
        const next = Math.max(0, (scrollPos.get(target) ?? 0) - count);
        scrollPos.set(target, next);
        if (next === 0) inMode.set(target, false);
        return '';
      }
    }
    if (command === 'load-buffer' || command === 'paste-buffer') {
      return '';
    }
    throw new Error(`unexpected tmux command: ${args.join(' ')}`);
  };

  return { calls, inMode, scrollPos, run };
}

test('scroll up resolves stable pane_id, enters copy-mode -e once, and uses send-keys -X -N scroll-up', async () => {
  const tmux = fakeTmux({ 'slot-1:0.0': '%42' });
  const scroll = createTerminalScroller(tmux.run);

  assert.deepEqual(await scroll('slot-1:0.0', 'up', 5), { scrolled: true, paneId: '%42' });
  assert.deepEqual(await scroll('%42', 'up', 3), { scrolled: true, paneId: '%42' });

  assert.deepEqual(tmux.calls, [
    ['display-message', '-p', '-t', 'slot-1:0.0', '#{pane_id}'],
    ['display-message', '-p', '-t', '%42', '#{pane_in_mode}'],
    ['copy-mode', '-e', '-t', '%42'],
    ['send-keys', '-t', '%42', '-X', '-N', '5', 'scroll-up'],
    ['display-message', '-p', '-t', '%42', '#{pane_id}'],
    ['display-message', '-p', '-t', '%42', '#{pane_in_mode}'],
    ['send-keys', '-t', '%42', '-X', '-N', '3', 'scroll-up'],
  ]);
  assert.equal(tmux.inMode.get('%42'), true);
  assert.equal(tmux.scrollPos.get('%42'), 8);
});

test('scroll down when not in copy-mode is a safe no-op', async () => {
  const tmux = fakeTmux();
  const scroll = createTerminalScroller(tmux.run);

  assert.deepEqual(await scroll('%42', 'down', 4), { scrolled: false, paneId: '%42' });
  assert.deepEqual(tmux.calls, [
    ['display-message', '-p', '-t', '%42', '#{pane_id}'],
    ['display-message', '-p', '-t', '%42', '#{pane_in_mode}'],
  ]);
  assert.equal(tmux.inMode.get('%42') ?? false, false);
});

test('scroll down while in copy-mode scrolls down and exits copy-mode at bottom', async () => {
  const tmux = fakeTmux();
  const scroll = createTerminalScroller(tmux.run);

  await scroll('%42', 'up', 6);
  assert.deepEqual(await scroll('%42', 'down', 6), { scrolled: true, paneId: '%42' });
  assert.equal(tmux.inMode.get('%42'), false);
  // Subsequent scroll down at bottom is a no-op again.
  assert.deepEqual(await scroll('%42', 'down', 3), { scrolled: false, paneId: '%42' });
});

test('concurrent scrolls across aliases resolving to the same pane_id serialize cleanly', async () => {
  const tmux = fakeTmux({ 'session:dev.0': '%7', 'session:0.0': '%7' });
  let releaseCopyMode!: () => void;
  const holdCopyMode = new Promise<void>((resolve) => {
    releaseCopyMode = resolve;
  });
  const run = async (args: string[]) => {
    if (args[0] === 'copy-mode') await holdCopyMode;
    return tmux.run(args);
  };
  const scroll = createTerminalScroller(run);

  const first = scroll('session:dev.0', 'up', 4);
  const second = scroll('session:0.0', 'up', 2);
  releaseCopyMode();
  assert.deepEqual(await Promise.all([first, second]), [
    { scrolled: true, paneId: '%7' },
    { scrolled: true, paneId: '%7' },
  ]);

  const copyModeCalls = tmux.calls.filter((call) => call[0] === 'copy-mode');
  assert.equal(copyModeCalls.length, 1);
  assert.equal(tmux.scrollPos.get('%7'), 6);
});

test('rejects invalid pane targets, unresolvable pane IDs, directions, and line counts', async () => {
  const tmux = fakeTmux({ 'broken-session': '' });
  const scroll = createTerminalScroller(tmux.run);

  await assert.rejects(scroll('', 'up', 3), /valid tmux pane target/);
  await assert.rejects(scroll('pane\nname', 'up', 3), /valid tmux pane target/);
  await assert.rejects(scroll('%1', 'left', 3), /direction must be/);
  await assert.rejects(scroll('%1', 'up', 0), /lines must be an integer/);
  await assert.rejects(scroll('%1', 'up', 51), /lines must be an integer/);
  await assert.rejects(scroll('%1', 'up', 2.5), /lines must be an integer/);
  assert.equal(tmux.calls.length, 0);

  await assert.rejects(scroll('broken-session', 'up', 3), /stable pane ID/);
});

test('scroll down tolerates copy-mode exiting concurrently between probe and send-keys -X', async () => {
  const run = async (args: string[]): Promise<string> => {
    if (args[0] === 'display-message' && args.at(-1) === '#{pane_id}') return '%9\n';
    if (args[0] === 'display-message' && args.at(-1) === '#{pane_in_mode}') return '1\n';
    if (args[0] === 'send-keys') {
      const error = new Error('Command failed') as Error & { stderr?: string };
      error.stderr = 'not in a mode\n';
      throw error;
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  const scroll = createTerminalScroller(run);
  assert.deepEqual(await scroll('%9', 'down', 3), { scrolled: false, paneId: '%9' });
});

test('exitCopyModeIfActive cancels copy-mode before live input and ignores benign not-in-mode races', async () => {
  const tmux = fakeTmux({ 'slot-1:0.0': '%12' });
  tmux.inMode.set('%12', true);

  const paneId = await exitCopyModeIfActive(tmux.run, 'slot-1:0.0');
  assert.equal(paneId, '%12');
  assert.equal(tmux.inMode.get('%12'), false);
  assert.deepEqual(tmux.calls, [
    ['display-message', '-p', '-t', 'slot-1:0.0', '#{pane_id}\t#{pane_in_mode}'],
    ['send-keys', '-t', '%12', '-X', 'cancel'],
  ]);

  // Benign race when copy-mode exits between probe and cancel is ignored.
  const racePane = await exitCopyModeIfActive(async (args) => {
    if (args[0] === 'display-message') return '%12\t1\n';
    const err = new Error('Command failed') as Error & { stderr?: string };
    err.stderr = 'not in a mode\n';
    throw err;
  }, '%12');
  assert.equal(racePane, '%12');
});

test('createTerminalInputWriter resolves pane_id, checks receipt BEFORE copy-mode probe, and pins retries to original pane', async () => {
  const calls: string[][] = [];
  let activePane = '%42';
  let inMode = true;
  const run = async (args: string[]): Promise<string> => {
    calls.push([...args]);
    if (args[0] === 'display-message' && args.at(-1) === '#{pane_id}') return `${activePane}\n`;
    if (args[0] === 'display-message' && args.at(-1) === '#{pane_in_mode}') {
      return inMode ? '1\n' : '0\n';
    }
    if (args[0] === 'send-keys' && args.includes('-X')) {
      inMode = false;
      return '';
    }
    if (args[0] === 'show-options') return '';
    return '';
  };
  const sendOnce = createTerminalInputWriter(run, () => 1_000);
  assert.equal(await sendOnce('slot-1', 'hi\r', false, { stream: 'q1', n: 1 }, true), true);

  // Verify receipt lookup ran BEFORE the copy-mode probe.
  const showIdx = calls.findIndex((c) => c[0] === 'show-options' && c.includes('-pqv'));
  const modeIdx = calls.findIndex(
    (c) => c[0] === 'display-message' && c.at(-1) === '#{pane_in_mode}',
  );
  assert.ok(
    showIdx !== -1 && modeIdx !== -1 && showIdx < modeIdx,
    'receipt lookup must precede copy-mode check',
  );

  // Every tmux call after the initial pane_id resolution targets pinned %42.
  for (const call of calls.slice(1)) {
    const tIndex = call.indexOf('-t');
    if (tIndex !== -1) {
      assert.equal(call[tIndex + 1], '%42', `expected pinned %42 in ${call.join(' ')}`);
    }
  }
  assert.ok(
    calls.some((c) => c[0] === 'send-keys' && c.includes('-X') && c.includes('cancel')),
    'must exit copy-mode on pinned pane before writing',
  );
  assert.ok(
    calls.some((c) => c[0] === 'set-option' && c.includes('%42')),
    'must record input receipt on the same pinned pane',
  );

  // P1: Active pane on bare session alias switches %42 -> %43 before retry and next seq.
  activePane = '%43';
  const callsBeforeRetry = calls.length;
  // Retry of seq=1 returns idempotent duplicate immediately and NEVER touches %43.
  assert.equal(await sendOnce('slot-1', 'hi\r', false, { stream: 'q1', n: 1 }, true), false);
  assert.equal(calls.length, callsBeforeRetry);

  // New seq=2 on the same stream must refuse rather than typing into %43.
  await assert.rejects(
    sendOnce('slot-1', 'next\r', false, { stream: 'q1', n: 2 }, true),
    /Terminal target pane changed from %42 to %43/,
  );
  assert.equal(
    calls.slice(callsBeforeRetry).some((c) => c[0] === 'paste-buffer' || c[0] === 'send-keys'),
    false,
  );
});

test('createTerminalInputWriter preserves highest delivered sequence on pane-cache replay', async () => {
  const calls: string[][] = [];
  let activePane = '%42';
  const run = async (args: string[]): Promise<string> => {
    calls.push([...args]);
    if (args[0] === 'display-message' && args.at(-1) === '#{pane_id}') return `${activePane}\n`;
    if (args[0] === 'display-message' && args.at(-1) === '#{pane_in_mode}') return '0\n';
    if (args[0] === 'show-options') return '';
    return '';
  };
  const sendOnce = createTerminalInputWriter(run, () => 2_000);

  // Deliver seq=5 directly on %42 (populates pane cache typed['%42']['s1'] = 5).
  assert.equal(await sendOnce('%42', 'five\r', false, { stream: 's1', n: 5 }, true), true);

  // Replay older seq=2 through alias 'slot-1' (hits pane cache, binds 'slot-1\0s1' to %42 with lastSeq=5).
  assert.equal(await sendOnce('slot-1', 'two\r', false, { stream: 's1', n: 2 }, true), false);

  // Even after the bare session switches active pane %42 -> %43, replaying seq=4 must still
  // return duplicate (proving lastSeq was preserved at 5, not lowered to 2) without touching %43.
  activePane = '%43';
  const callsBeforeSeq4 = calls.length;
  assert.equal(await sendOnce('slot-1', 'four\r', false, { stream: 's1', n: 4 }, true), false);
  assert.equal(calls.length, callsBeforeSeq4);

  // And seq=6 must reject because the stream remains pinned to %42.
  await assert.rejects(
    sendOnce('slot-1', 'six\r', false, { stream: 's1', n: 6 }, true),
    /Terminal target pane changed from %42 to %43/,
  );
});

// Real tmux only on the test runner's private server (scripts/quality/run-tsx-tests.mjs).
const tmuxSandbox =
  !process.env.TMUX &&
  process.env.TMUX_TMPDIR &&
  process.env.FARMSLOT_TMUX_SANDBOX ===
    `${process.env.TMUX_TMPDIR}/tmux-${process.getuid?.() ?? 0}/default`
    ? process.env.FARMSLOT_TMUX_SANDBOX
    : null;

test('real tmux scrolls copy-mode with zero stdin bytes and exits copy-mode when live input arrives', async (t) => {
  if (!tmuxSandbox) {
    t.skip('needs the test runner tmux sandbox (FARMSLOT_TMUX_SANDBOX)');
    return;
  }
  const tmux = async (args: string[], input?: string): Promise<string> => {
    const operation = execFileAsync('tmux', ['-S', tmuxSandbox, '-f', '/dev/null', ...args], {
      timeout: 3000,
    });
    const written =
      input === undefined
        ? undefined
        : new Promise<void>((resolve, reject) => {
            operation.child.stdin!.once('error', reject);
            operation.child.stdin!.end(input, resolve);
          });
    const [result] = await Promise.all([operation, written]);
    return result.stdout;
  };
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
    assert.deepEqual(await scroll(pane, 'down', 5), { scrolled: false, paneId: pane });
    assert.equal(
      (await tmux(['display-message', '-p', '-t', pane, '#{pane_in_mode}'])).trim(),
      '0',
    );

    // 2. Scroll up via session alias resolves stable pane_id, enters copy-mode -e, and scrolls up.
    assert.deepEqual(await scroll(session, 'up', 10), { scrolled: true, paneId: pane });
    assert.equal(
      (await tmux(['display-message', '-p', '-t', pane, '#{pane_in_mode}'])).trim(),
      '1',
    );
    const posAfterFirstUp = Number(
      (await tmux(['display-message', '-p', '-t', pane, '#{scroll_position}'])).trim(),
    );
    assert.ok(posAfterFirstUp >= 10, `expected scroll_position >= 10, got ${posAfterFirstUp}`);

    // 3. Second scroll up moves further up while staying in copy-mode.
    assert.deepEqual(await scroll(pane, 'up', 5), { scrolled: true, paneId: pane });
    const posAfterSecondUp = Number(
      (await tmux(['display-message', '-p', '-t', pane, '#{scroll_position}'])).trim(),
    );
    assert.ok(
      posAfterSecondUp > posAfterFirstUp,
      `expected scroll_position (${posAfterSecondUp}) > ${posAfterFirstUp}`,
    );

    // 4. Scroll down back to the bottom exits copy-mode cleanly because of `-e`.
    assert.deepEqual(await scroll(pane, 'down', 25), { scrolled: true, paneId: pane });
    assert.equal(
      (await tmux(['display-message', '-p', '-t', pane, '#{pane_in_mode}'])).trim(),
      '0',
    );

    // 5. Scroll down again at live prompt is still a no-op.
    assert.deepEqual(await scroll(pane, 'down', 5), { scrolled: false, paneId: pane });
    assert.equal(
      (await tmux(['display-message', '-p', '-t', pane, '#{pane_in_mode}'])).trim(),
      '0',
    );

    // 6. CRITICAL SAFETY INVARIANT: zero bytes were ever injected into the foreground app's stdin!
    await new Promise((resolve) => setTimeout(resolve, 50));
    const stdinBytesBeforeInput = readFileSync(stdinCapturePath);
    assert.equal(
      stdinBytesBeforeInput.length,
      0,
      `expected 0 bytes on foreground stdin, received ${JSON.stringify(stdinBytesBeforeInput.toString('utf8'))}`,
    );

    // 7. Scroll up into copy-mode again, then deliver live input via tmux.send path:
    //    must exit copy-mode (pane_in_mode === '0') AND deliver the keystroke to the live pane!
    assert.deepEqual(await scroll(pane, 'up', 12), { scrolled: true, paneId: pane });
    assert.equal(
      (await tmux(['display-message', '-p', '-t', pane, '#{pane_in_mode}'])).trim(),
      '1',
    );
    await writeLiteralTerminalInput(tmux, pane, 'LIVE_OK\r');
    assert.equal(
      (await tmux(['display-message', '-p', '-t', pane, '#{pane_in_mode}'])).trim(),
      '0',
    );
    let captured = '';
    for (let wait = 0; wait < 30; wait++) {
      captured = readFileSync(stdinCapturePath, 'utf8');
      if (captured.includes('LIVE_OK')) break;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.match(captured, /LIVE_OK/);
  } finally {
    await tmux(['kill-session', '-t', session]).catch(() => {});
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
