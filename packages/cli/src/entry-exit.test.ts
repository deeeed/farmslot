import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { installStdoutEpipeHandler, type StdoutEpipeTarget } from './output.js';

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

test('installStdoutEpipeHandler suppresses EPIPE, turns further writes into no-ops, and re-throws non-EPIPE errors', () => {
  const writes: string[] = [];
  const emitter = new EventEmitter();
  const stdout: StdoutEpipeTarget = {
    on: (event, listener) => emitter.on(event, listener),
    write: ((
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
      cb?: (err?: Error | null) => void,
    ) => {
      writes.push(String(chunk));
      const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
      callback?.(null);
      return true;
    }) as NodeJS.WriteStream['write'],
  };

  const guard = installStdoutEpipeHandler(stdout);
  let closeCalls = 0;
  let unsubscribedCalls = 0;
  guard.onClose(() => {
    closeCalls += 1;
  });
  const unsubscribe = guard.onClose(() => {
    unsubscribedCalls += 1;
  });
  unsubscribe();
  assert.equal(guard.isBroken(), false);
  assert.equal(stdout.write?.('before'), true);
  assert.deepEqual(writes, ['before']);

  const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  assert.doesNotThrow(() => emitter.emit('error', epipe));
  assert.equal(guard.isBroken(), true);
  assert.equal(closeCalls, 1);
  assert.equal(unsubscribedCalls, 0);
  // Late subscribers are notified immediately once stdout is already closed.
  let lateCalls = 0;
  guard.onClose(() => {
    lateCalls += 1;
  });
  assert.equal(lateCalls, 1);

  let callbackCalled = false;
  assert.equal(
    stdout.write?.('after', () => {
      callbackCalled = true;
    }),
    true,
  );
  assert.equal(callbackCalled, true);
  assert.deepEqual(writes, ['before']);

  const enospc = Object.assign(new Error('write ENOSPC'), { code: 'ENOSPC' });
  assert.throws(() => emitter.emit('error', enospc), /write ENOSPC/);

  // Plain EventEmitter without write also works directly without casting.
  const bare = new EventEmitter();
  const bareGuard = installStdoutEpipeHandler(bare);
  assert.doesNotThrow(() => bare.emit('error', epipe));
  assert.equal(bareGuard.isBroken(), true);
  assert.throws(() => bare.emit('error', enospc), /write ENOSPC/);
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

test('failing CLI command with closed stdout preserves non-zero exit without EPIPE stack trace', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'farmslot-cli-epipe-fail-'));
  try {
    const child = spawn(tsxBin, [entry, 'prepare', '--json'], {
      cwd: packageDir,
      env: { ...process.env, FARMSLOT_HOME: home, TSX_TSCONFIG_PATH: tsconfigPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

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
    assert.notEqual(code, 0, `expected non-zero exit to be preserved on EPIPE; stderr=${stderr}`);
    assert.doesNotMatch(stderr, /EPIPE/, `expected no EPIPE stack trace on stderr, got: ${stderr}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('large OutputContext.writeJson output lets finally cleanup run and preserves exit code after reader closes early', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'farmslot-cli-epipe-cleanup-'));
  try {
    for (const scenario of [
      { name: 'success', exitCode: 0 },
      { name: 'failure', exitCode: 2 },
    ]) {
      const marker = path.join(dir, `${scenario.name}.cleaned`);
      const script = `
        import { writeFileSync } from 'node:fs';
        import { installStdoutEpipeHandler, OutputContext } from './src/output.ts';
        installStdoutEpipeHandler();
        const out = new OutputContext(true);
        const rows = Array.from({ length: 4000 }, (_, i) => ({
          index: i,
          payload: 'x'.repeat(120),
        }));
        (async () => {
          try {
            out.writeJson({ ok: ${scenario.exitCode === 0}, rows });
            // Yield once so async EPIPE fires before finally runs.
            await new Promise((resolve) => setTimeout(resolve, 25));
            out.writeJson({ trailing: true });
            if (${scenario.exitCode} !== 0) process.exitCode = ${scenario.exitCode};
          } finally {
            writeFileSync(${JSON.stringify(marker)}, 'cleaned');
          }
        })();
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
        child.once('close', (exitCode, exitSignal) =>
          resolve({ code: exitCode, signal: exitSignal }),
        );
      });

      assert.equal(sawFirstChunk, true, `${scenario.name}: expected initial JSON chunk`);
      assert.equal(signal, null, `${scenario.name}: expected normal exit, got signal ${signal}`);
      assert.equal(
        code,
        scenario.exitCode,
        `${scenario.name}: expected exit ${scenario.exitCode}, got ${code}; stderr=${stderr}`,
      );
      assert.equal(stderr, '', `${scenario.name}: expected empty stderr, got: ${stderr}`);
      assert.equal(existsSync(marker), true, `${scenario.name}: finally cleanup must run`);
      assert.equal(readFileSync(marker, 'utf8'), 'cleaned');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
