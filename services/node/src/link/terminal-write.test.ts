import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { nodeLinkCapabilities } from '@farmslot/protocol';

import { createTerminalInputWriter } from '../commands/terminal-input.js';

import { openNodeLinkTerminal } from './terminal.js';
import { createTmuxControlWriter, parseTmuxAttachArgv } from './tmux-control-writer.js';

const execFileAsync = promisify(execFile);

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

test('tmux control writer keeps input pinned to the target pane and shares durable seq receipts across replacement and tmux.send', async (t) => {
  const tmuxDir = await realpath(await mkdtemp('/tmp/nl-ctl-'));
  const tmuxEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k !== 'TMUX') tmuxEnv[k] = v;
  }
  tmuxEnv.TMUX_TMPDIR = tmuxDir;
  await writeFile(path.join(tmuxDir, 'tmux.conf'), '');
  const runTmux = async (args: string[]) => {
    const { stdout } = await execFileAsync(
      'tmux',
      ['-f', path.join(tmuxDir, 'tmux.conf'), ...args],
      {
        env: tmuxEnv,
      },
    );
    return stdout.trim();
  };
  t.after(async () => {
    await runTmux(['kill-server']).catch(() => undefined);
    await rm(tmuxDir, { recursive: true, force: true });
  });

  const pane0File = path.join(tmuxDir, 'pane0.log');
  const pane1File = path.join(tmuxDir, 'pane1.log');
  // Redirect each pane's stdin directly to a log file so capture assertions are immune to TTY echo timing.
  await runTmux(['new-session', '-d', '-s', 'pin-test', `sh -c 'exec cat > "${pane0File}"'`]);
  const pane0 = await runTmux(['display-message', '-p', '-t', 'pin-test', '#{pane_id}']);
  // Split window so another client's active pane moves to pane1; pinned writes must still hit pane0!
  await runTmux(['split-window', '-t', 'pin-test', `sh -c 'exec cat > "${pane1File}"'`]);
  const pane1 = await runTmux(['display-message', '-p', '-t', 'pin-test', '#{pane_id}']);
  assert.notEqual(pane0, pane1);

  const parsed = parseTmuxAttachArgv([
    'tmux',
    'if-shell',
    '-F',
    '-t',
    '=pin-test:0.0',
    `#{&&:#{==:#{session_name},pin-test},#{==:#{pane_id},${pane0}}}`,
    "attach-session -t '=pin-test:0.0'",
    "display-message -p 'Worker pane changed before attachment'",
  ]);
  assert.equal(parsed?.session, 'pin-test');
  assert.equal(parsed?.explicitPaneId, pane0);

  const writer1 = createTmuxControlWriter({
    binary: 'tmux',
    session: 'pin-test',
    target: pane0,
    explicitPaneId: pane0,
    env: tmuxEnv,
  });
  t.after(() => writer1.close());

  assert.equal(await writer1.write('ONLY_PANE_ZERO\n', { stream: 'shared', n: 5 }, pane0), true);
  assert.equal(await writer1.write('ONLY_PANE_ZERO\n', { stream: 'shared', n: 5 }, pane0), false);
  // Mismatched expected pane fails closed with TERMINAL_UNAVAILABLE
  await assert.rejects(() => writer1.write('WRONG_PANE\n', { stream: 'shared', n: 6 }, pane1), {
    code: 'TERMINAL_UNAVAILABLE',
  });

  // Close writer1 and open a replacement writer2 + fallback tmux.send writer:
  // both must read the durable @farmslot_input_shared pane option and skip seq n=5!
  writer1.close();
  const writer2 = createTmuxControlWriter({
    binary: 'tmux',
    session: 'pin-test',
    target: pane0,
    explicitPaneId: pane0,
    env: tmuxEnv,
  });
  t.after(() => writer2.close());
  assert.equal(await writer2.write('ONLY_PANE_ZERO\n', { stream: 'shared', n: 5 }, pane0), false);

  const fallbackSend = createTerminalInputWriter((args) => runTmux(args));
  assert.equal(
    await fallbackSend(pane0, 'ONLY_PANE_ZERO\n', false, { stream: 'shared', n: 5 }, true),
    false,
  );

  let log0 = '';
  for (let i = 0; i < 20; i += 1) {
    log0 = await readFile(pane0File, 'utf8').catch(() => '');
    if (log0.includes('ONLY_PANE_ZERO')) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const log1 = await readFile(pane1File, 'utf8').catch(() => '');
  assert.equal((log0.match(/ONLY_PANE_ZERO/g) ?? []).length, 1);
  assert.equal(log1.includes('ONLY_PANE_ZERO'), false);
});
