import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';

import { nodeLinkCapabilities } from '@farmslot/protocol';

import { createTerminalInputWriter } from '../commands/terminal-input.js';
import { createPaneInputSequenceTracker } from '../commands/terminal-input-tracker.js';

import { openNodeLinkTerminal } from './terminal.js';
import { createTmuxControlWriter, parseTmuxAttachArgv } from './tmux-control-writer.js';

test('nodeLinkCapabilities preserves terminalWrite=1 through node.connect handshake', () => {
  const parsed = nodeLinkCapabilities({
    commands: 1,
    streams: 1,
    priority: 1,
    terminalWrite: 1,
    operations: ['process.run'],
  });
  assert.equal(parsed?.terminalWrite, 1);
  const older = nodeLinkCapabilities({ commands: 1, operations: ['process.run'] });
  assert.equal(older?.terminalWrite, undefined);
});

test('direct PTY write echoes with zero subprocess spawns, deduplicates seq, and sanitizes bracketed paste', async (t) => {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-pty-write-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const controller = new AbortController();
  t.after(() => controller.abort());

  let outputText = '';
  let waitResolve: (() => void) | null = null;
  let waitNeedle = '';
  const waitFor = (needle: string) =>
    new Promise<void>((resolve) => {
      if (outputText.includes(needle)) {
        resolve();
        return;
      }
      waitNeedle = needle;
      waitResolve = resolve;
    });

  const terminal = await openNodeLinkTerminal(
    {
      argv: [
        process.execPath,
        '-e',
        'process.stdin.setRawMode?.(true); process.stdin.resume(); process.stdout.write("READY\\n"); process.stdin.on("data", (buf) => { process.stdout.write("GOT:" + JSON.stringify(buf.toString("utf8")) + "\\n"); });',
      ],
      cwd,
      timeoutMs: 8000,
      maxOutputBytes: 256 * 1024,
      terminal: { cols: 80, rows: 24 },
    },
    controller.signal,
    async (update) => {
      if (update.kind !== 'output') return;
      outputText += update.text;
      if (waitResolve && outputText.includes(waitNeedle)) {
        const done = waitResolve;
        waitResolve = null;
        done();
      }
    },
  );

  await waitFor('READY');

  // 1. Direct keystroke write + duplicate seq suppression
  const t0 = performance.now();
  assert.equal(await terminal.write('hello\r', { stream: 's1', n: 1 }), true);
  assert.equal(await terminal.write('hello\r', { stream: 's1', n: 1 }), false);
  await waitFor('GOT:"hello\\r"');
  const echoMs = performance.now() - t0;
  assert.ok(echoMs < 500, `expected fast direct PTY echo, got ${echoMs.toFixed(1)}ms`);

  // 2. Bracketed paste sanitizes embedded C0/ESC (\x03, \x1b) while preserving outer paste framing
  const dirtyPaste = '\x1b[200~safe\x03evil\x1b[31m\x1b[201~';
  assert.equal(await terminal.write(dirtyPaste, { stream: 's1', n: 2 }), true);
  await waitFor('GOT:"\\u001b[200~safeevil[31m\\u001b[201~"');

  controller.abort();
  const result = await terminal.result;
  assert.equal(result.exitCode, 130);
  await assert.rejects(() => terminal.write('after-close', { stream: 's1', n: 3 }), {
    code: 'TERMINAL_CLOSED',
  });
});

// Real tmux only on the test runner's private server (scripts/quality/run-tsx-tests.mjs).
const tmuxSandbox =
  !process.env.TMUX &&
  process.env.TMUX_TMPDIR &&
  process.env.FARMSLOT_TMUX_SANDBOX ===
    `${process.env.TMUX_TMPDIR}/tmux-${process.getuid?.() ?? 0}/default`
    ? process.env.FARMSLOT_TMUX_SANDBOX
    : null;

test('tmux control writer keeps input pinned to the target pane and shares durable seq receipts across replacement and tmux.send', async (t) => {
  if (!tmuxSandbox) {
    t.skip('needs the test runner tmux sandbox (FARMSLOT_TMUX_SANDBOX)');
    return;
  }
  const logDir = await mkdtemp(path.join(tmpdir(), 'nl-ctl-'));
  const tmuxEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k !== 'TMUX' && k !== 'TMUX_PANE') tmuxEnv[k] = v;
  }
  const runTmux = (args: string[], input?: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const child = spawn('tmux', ['-S', tmuxSandbox, '-f', '/dev/null', ...args], {
        env: tmuxEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.once('error', reject);
      child.once('close', (code) => {
        if (code === 0) resolve(stdout.trim());
        else reject(new Error(stderr.trim() || `tmux exited ${code}`));
      });
      if (input !== undefined) child.stdin.end(input, 'utf8');
      else child.stdin.end();
    });
  try {
    await runTmux(['-V']);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      t.skip('tmux is not installed');
      return;
    }
    throw error;
  }
  const session = `farmslot_pin_${process.pid}_${Date.now()}`;
  t.after(async () => {
    await runTmux(['kill-session', '-t', session]).catch(() => undefined);
    await rm(logDir, { recursive: true, force: true });
  });

  const pane0File = path.join(logDir, 'pane0.log');
  const pane1File = path.join(logDir, 'pane1.log');
  // Redirect each pane's stdin directly to a log file so capture assertions are immune to TTY echo timing.
  let pane0 = '';
  for (let attempt = 1; !pane0; attempt++) {
    try {
      pane0 = await runTmux([
        'new-session',
        '-d',
        '-P',
        '-F',
        '#{pane_id}',
        '-s',
        session,
        `sh -c 'exec cat > "${pane0File}"'`,
      ]);
      await new Promise((resolve) => setTimeout(resolve, 50));
      await runTmux(['has-session', '-t', session]);
    } catch (error) {
      pane0 = '';
      if (attempt === 3) throw error;
    }
  }
  // Split window so another client's active pane moves to pane1; pinned writes must still hit pane0!
  await runTmux(['split-window', '-t', session, `sh -c 'exec cat > "${pane1File}"'`]);
  const pane1 = await runTmux(['display-message', '-p', '-t', session, '#{pane_id}']);
  assert.notEqual(pane0, pane1);

  const parsed = parseTmuxAttachArgv([
    'tmux',
    'if-shell',
    '-F',
    '-t',
    `=${session}:0.0`,
    `#{&&:#{==:#{session_name},${session}},#{==:#{pane_id},${pane0}}}`,
    `attach-session -t '=${session}:0.0'`,
    "display-message -p 'Worker pane changed before attachment'",
  ]);
  assert.equal(parsed?.session, session);
  assert.equal(parsed?.explicitPaneId, pane0);

  const sharedTracker = createPaneInputSequenceTracker();
  const writer1 = createTmuxControlWriter({
    binary: 'tmux',
    session,
    target: pane0,
    explicitPaneId: pane0,
    env: tmuxEnv,
    tracker: sharedTracker,
  });
  t.after(() => writer1.close());

  assert.equal(await writer1.write('ONLY_PANE_ZERO\n', { stream: 'shared', n: 5 }, pane0), true);
  assert.equal(await writer1.write('ONLY_PANE_ZERO\n', { stream: 'shared', n: 5 }, pane0), false);
  // Mismatched expected pane fails closed before admission with TERMINAL_FALLBACK
  await assert.rejects(() => writer1.write('WRONG_PANE\n', { stream: 'shared', n: 6 }, pane1), {
    code: 'TERMINAL_FALLBACK',
  });

  // Even with `synchronize-panes on`, control-mode paste-buffer must confine delivery to pane0 only!
  await runTmux(['set-window-option', '-t', session, 'synchronize-panes', 'on']);
  assert.equal(
    await writer1.write('SYNC_PANE_ZERO_ONLY\n', { stream: 'shared', n: 6 }, pane0),
    true,
  );
  await runTmux(['set-window-option', '-t', session, 'synchronize-panes', 'off']);

  // Close writer1 and open a replacement writer2 (fresh tracker) + fallback tmux.send writer
  // (sharing tracker after pre-seeding an older seq n=4): both must skip seq n=5!
  writer1.close();
  const writer2 = createTmuxControlWriter({
    binary: 'tmux',
    session,
    target: pane0,
    explicitPaneId: pane0,
    env: tmuxEnv,
  });
  t.after(() => writer2.close());
  assert.equal(await writer2.write('ONLY_PANE_ZERO\n', { stream: 'shared', n: 5 }, pane0), false);

  const fallbackSend = createTerminalInputWriter(
    (args, input) => runTmux(args, input),
    Date.now,
    sharedTracker,
  );
  assert.equal(
    await fallbackSend(pane0, 'ONLY_PANE_ZERO\n', false, { stream: 'shared', n: 5 }, true),
    false,
  );
  // Prove cross-writer sequence sharing: tmux.send writes n=6, control writer writes n=7,
  // and a retry of n=7 back through tmux.send sees n=7 in the shared tracker and skips it.
  assert.equal(
    await fallbackSend(pane0, 'SEQ_SIX\n', false, { stream: 'cross', n: 6 }, true),
    true,
  );
  const writer3 = createTmuxControlWriter({
    binary: 'tmux',
    session,
    target: pane0,
    explicitPaneId: pane0,
    env: tmuxEnv,
    tracker: sharedTracker,
  });
  t.after(() => writer3.close());
  assert.equal(await writer3.write('SEQ_SEVEN\n', { stream: 'cross', n: 7 }, pane0), true);
  assert.equal(
    await fallbackSend(pane0, 'SEQ_SEVEN\n', false, { stream: 'cross', n: 7 }, true),
    false,
  );

  let log0 = '';
  for (let i = 0; i < 20; i += 1) {
    log0 = await readFile(pane0File, 'utf8').catch(() => '');
    if (log0.includes('SEQ_SEVEN')) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const log1 = await readFile(pane1File, 'utf8').catch(() => '');
  assert.equal((log0.match(/ONLY_PANE_ZERO/g) ?? []).length, 1);
  assert.equal((log0.match(/SYNC_PANE_ZERO_ONLY/g) ?? []).length, 1);
  assert.equal((log0.match(/SEQ_SIX/g) ?? []).length, 1);
  assert.equal((log0.match(/SEQ_SEVEN/g) ?? []).length, 1);
  assert.equal(log1.includes('ONLY_PANE_ZERO'), false);
  assert.equal(log1.includes('SYNC_PANE_ZERO_ONLY'), false);
});
