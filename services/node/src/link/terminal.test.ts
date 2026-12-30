import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { openNodeLinkTerminal } from './terminal.js';

test('real node PTY starts, streams, resizes and confirms cancelled attachment closeout', async (t) => {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), 'node-link-pty-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const controller = new AbortController();
  t.after(() => controller.abort());
  const updates: string[] = [];
  let dimensions!: () => void;
  const resized = new Promise<void>((resolve) => {
    dimensions = resolve;
  });
  const terminal = await openNodeLinkTerminal(
    {
      argv: [
        process.execPath,
        '-e',
        'process.stdout.write("START"); process.on("SIGWINCH", () => process.stdout.write("SIZE="+process.stdout.columns)); setInterval(()=>{},1000)',
      ],
      cwd,
      timeoutMs: 5000,
      maxOutputBytes: 64 * 1024,
      terminal: { cols: 80, rows: 24 },
    },
    controller.signal,
    async (update) => {
      updates.push(update.kind === 'started' ? 'STARTED' : update.text);
      if (updates.join('').includes('START') && update.kind !== 'started')
        terminal.resize({ cols: 110, rows: 30 });
      if (updates.join('').includes('SIZE=110')) dimensions();
    },
  );
  await resized;
  assert.equal(updates[0], 'STARTED');
  controller.abort();
  const result = await terminal.result;
  assert.equal(result.exitCode, 130);
  assert.throws(() => terminal.resize({ cols: 80, rows: 24 }), { code: 'TERMINAL_CLOSED' });
});

test('stalled PTY consumer cannot prevent cancellation and confirmed closeout', async (t) => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  let stalled!: () => void;
  const awaitingCredit = new Promise<void>((resolve) => {
    stalled = resolve;
  });
  const terminal = await openNodeLinkTerminal(
    {
      argv: [
        process.execPath,
        '-e',
        'process.stdout.write("x".repeat(100000));setInterval(()=>{},1000)',
      ],
      cwd: tmpdir(),
      timeoutMs: 5000,
      maxOutputBytes: 1024 * 1024,
      terminal: { cols: 80, rows: 24 },
    },
    controller.signal,
    async (update, signal) => {
      if (update.kind === 'started') return;
      stalled();
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        if (signal.aborted) reject(signal.reason);
      });
    },
  );
  await awaitingCredit;
  controller.abort();
  assert.equal((await terminal.result).exitCode, 130);
});

test('a session attach types into its pane and brackets a repaint as one update', async (t) => {
  const cwd = await realpath(await mkdtemp('/tmp/nl-sync-'));
  const tmux = execFileSync('which', ['tmux'], { encoding: 'utf8' }).trim();
  const repaint =
    'process.stdin.once("data",()=>process.stdout.write("\\x1b[?2026h\\x1b[2J\\x1b[H"+"FRAME\\r\\n".repeat(20)+"END\\x1b[?2026l"))';
  const { TMUX, TMUX_TMPDIR } = process.env;
  delete process.env.TMUX;
  process.env.TMUX_TMPDIR = cwd;
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    execFileSync(tmux, ['kill-server']);
    delete process.env.TMUX_TMPDIR;
    Object.assign(process.env, TMUX ? { TMUX } : {}, TMUX_TMPDIR ? { TMUX_TMPDIR } : {});
    await rm(cwd, { recursive: true, force: true });
  });
  execFileSync(tmux, [
    ...['-f', '/dev/null', 'new-session', '-d', '-s', 'sync', '-x', '80', '-y', '24'],
    `exec '${process.execPath}' -e '${repaint}'`,
  ]);
  execFileSync(tmux, ['set', '-g', 'status', 'off']);
  let output = '';
  let changed: () => void = () => undefined;
  const terminal = await openNodeLinkTerminal(
    {
      argv: [tmux, 'attach-session', '-t', '=sync'],
      cwd,
      timeoutMs: 8000,
      maxOutputBytes: 256 * 1024,
      terminal: { cols: 80, rows: 24 },
    },
    controller.signal,
    async (update) => {
      output += update.text;
      changed();
    },
  );
  void terminal.result;
  const seen = async (pattern: RegExp) => {
    while (!pattern.test(output)) await new Promise<void>((resolve) => (changed = resolve));
  };
  await seen(/\x1b\[/);
  // Refused with TERMINAL_FALLBACK when tmux finds no pane for the attached session.
  assert.equal(await terminal.write('\r', { stream: 'keys', n: 1 }), true);
  await seen(/END/);
  await seen(/END[^]*\x1b\[\?2026l/);
  const begin = output.lastIndexOf('\x1b[?2026h', output.indexOf('FRAME'));
  assert.ok(begin >= 0, 'the repaint starts inside a synchronized update');
  assert.ok(!output.slice(begin, output.indexOf('END')).includes('\x1b[?2026l'));
});

test('a cleared screen travels with what replaces it, and alone when nothing does', async (t) => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const clear = '\\x1b[?2026h\\x1b[1;39r\\x1b[39S\\x1b[1;1H\\x1b[?2026l';
  const updates: string[] = [];
  let alone!: () => void;
  const clearedAlone = new Promise<void>((resolve) => (alone = resolve));
  const terminal = await openNodeLinkTerminal(
    {
      argv: [
        process.execPath,
        '-e',
        `const w=(s)=>process.stdout.write(s);w("OLD");setTimeout(()=>{w("${clear}");setTimeout(()=>{w("NEW");setTimeout(()=>w("${clear}"),100)},10)},100);setInterval(()=>{},1000)`,
      ],
      cwd: tmpdir(),
      timeoutMs: 5000,
      maxOutputBytes: 64 * 1024,
      terminal: { cols: 80, rows: 24 },
    },
    controller.signal,
    async (update) => {
      if (update.kind === 'started') return;
      updates.push(update.text);
      if (updates.join('').split('\x1b[39S').length === 3) alone();
    },
  );
  void terminal.result;
  await clearedAlone;
  assert.ok(
    updates.some((text) => text.includes('\x1b[39S') && text.includes('NEW')),
    JSON.stringify(updates),
  );
});
