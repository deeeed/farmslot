import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { installStdoutEpipeHandler } from './output.js';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(packageDir, '../..');
const tsxBin = path.join(repoRoot, 'node_modules', '.bin', 'tsx');
const entry = path.join(packageDir, 'src', 'entry.ts');
const tsconfigPath = path.join(packageDir, 'tsconfig.json');

test('unknown command exits non-zero (the 2026-07-09 `farmslot prepare` regression)', () => {
  // Isolated home so the CLI bootstrap never touches the operator's real state.
  const home = mkdtempSync(path.join(os.tmpdir(), 'farmslot-cli-exit-'));
  try {
    const result = spawnSync(tsxBin, [entry, 'prepare'], {
      cwd: packageDir,
      env: { ...process.env, FARMSLOT_HOME: home },
      encoding: 'utf-8',
      timeout: 60_000,
    });
    assert.notEqual(result.status, 0, `expected non-zero exit, got ${result.status}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('installStdoutEpipeHandler exits cleanly on EPIPE and re-throws non-EPIPE errors', () => {
  const stdout = new EventEmitter();
  let epipeCount = 0;
  installStdoutEpipeHandler(stdout as unknown as NodeJS.WriteStream, () => {
    epipeCount += 1;
  });

  const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  assert.doesNotThrow(() => stdout.emit('error', epipe));
  assert.equal(epipeCount, 1);

  const enospc = Object.assign(new Error('write ENOSPC'), { code: 'ENOSPC' });
  assert.throws(() => stdout.emit('error', enospc), /write ENOSPC/);
  assert.equal(epipeCount, 1);
});

test('piping CLI JSON output into a reader that closes early exits 0 without an EPIPE stack trace', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'farmslot-cli-epipe-'));
  try {
    const child = spawn(tsxBin, [entry, 'paths', '--json'], {
      cwd: packageDir,
      env: { ...process.env, FARMSLOT_HOME: home, TSX_TSCONFIG_PATH: tsconfigPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // Close the reader side immediately so the CLI's stdout write hits EPIPE,
    // reproducing `farmslot ... --json | head` closing the pipe early on Node 24+.
    child.stdout.destroy();

    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    const { code, signal } = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (exitCode, exitSignal) =>
        resolve({ code: exitCode, signal: exitSignal }),
      );
    });

    assert.equal(signal, null, `expected normal exit, got signal ${signal}; stderr=${stderr}`);
    assert.equal(code, 0, `expected exit 0 on EPIPE, got ${code}; stderr=${stderr}`);
    assert.equal(stderr, '', `expected no EPIPE stack trace on stderr, got: ${stderr}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('large OutputContext.writeJson output piped into a reader that closes after the first chunk exits 0 cleanly', async () => {
  const script = `
    import { installStdoutEpipeHandler, OutputContext } from './src/output.ts';
    installStdoutEpipeHandler();
    const out = new OutputContext(true);
    const rows = Array.from({ length: 4000 }, (_, i) => ({
      index: i,
      payload: 'x'.repeat(120),
    }));
    out.writeJson({ ok: true, rows });
  `;

  const child = spawn(tsxBin, ['-e', script], {
    cwd: packageDir,
    env: { ...process.env, TSX_TSCONFIG_PATH: tsconfigPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });

  let sawFirstChunk = false;
  child.stdout.once('data', () => {
    sawFirstChunk = true;
    child.stdout.destroy();
  });

  const { code, signal } = await new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (exitCode, exitSignal) => resolve({ code: exitCode, signal: exitSignal }));
  });

  assert.equal(sawFirstChunk, true, 'expected reader to receive initial JSON chunk before closing');
  assert.equal(signal, null, `expected normal exit, got signal ${signal}; stderr=${stderr}`);
  assert.equal(code, 0, `expected exit 0 on EPIPE, got ${code}; stderr=${stderr}`);
  assert.equal(stderr, '', `expected no EPIPE stack trace on stderr, got: ${stderr}`);
});
