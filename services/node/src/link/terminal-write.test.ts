import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';

import { openNodeLinkTerminal } from './terminal.js';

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
  assert.equal(terminal.write('hello\r', { stream: 's1', n: 1 }), true);
  assert.equal(terminal.write('hello\r', { stream: 's1', n: 1 }), false);
  await waitFor('GOT:"hello\\r"');
  const echoMs = performance.now() - t0;
  assert.ok(echoMs < 500, `expected fast direct PTY echo, got ${echoMs.toFixed(1)}ms`);

  // 2. Bracketed paste sanitizes embedded C0/ESC (\x03, \x1b) while preserving outer paste framing
  const dirtyPaste = '\x1b[200~safe\x03evil\x1b[31m\x1b[201~';
  assert.equal(terminal.write(dirtyPaste, { stream: 's1', n: 2 }), true);
  await waitFor('GOT:"\\u001b[200~safeevil[31m\\u001b[201~"');

  controller.abort();
  const result = await terminal.result;
  assert.equal(result.exitCode, 130);
  assert.throws(() => terminal.write('after-close', { stream: 's1', n: 3 }), {
    code: 'TERMINAL_CLOSED',
  });
});
