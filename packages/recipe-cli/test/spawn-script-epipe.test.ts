import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(packageDir, '../..');
const tsxBin = path.join(repoRoot, 'node_modules', '.bin', 'tsx');
const tsconfigPath = path.join(packageDir, 'tsconfig.json');

function killGroupBestEffort(pid: number | undefined): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, 'SIGKILL');
    } catch {
      // Already exited or not a process group leader.
    }
  }
}

test('spawnScriptStreaming terminates long-running stdout leaf cleanly when stdout reader closes', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'recipe-cli-stream-epipe-'));
  const marker = path.join(dir, 'cleaned');
  const leafPidFile = path.join(dir, 'leaf.pid');
  const leafScript = `
    require('node:fs').writeFileSync(${JSON.stringify(leafPidFile)}, String(process.pid));
    setInterval(() => process.stdout.write("line\\n".repeat(4000)), 10);
  `;
  const script = `
    import { writeFileSync } from 'node:fs';
    import { spawnScriptStreaming } from './src/harness/shared.ts';
    process.stdout.on('error', (err) => {
      if (err?.code === 'EPIPE') return;
      throw err;
    });
    (async () => {
      try {
        const result = await spawnScriptStreaming(process.execPath, ['-e', ${JSON.stringify(leafScript)}], ${JSON.stringify(dir)}, {
          forward: 'original',
          capture: false,
        });
        process.exitCode = result.status;
      } finally {
        writeFileSync(${JSON.stringify(marker)}, 'cleaned');
      }
    })();
  `;

  const child = spawn(tsxBin, ['-e', script], {
    cwd: packageDir,
    env: { ...process.env, TSX_TSCONFIG_PATH: tsconfigPath },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });

  t.after(() => {
    if (existsSync(leafPidFile)) {
      const leafPid = Number(readFileSync(leafPidFile, 'utf8').trim());
      killGroupBestEffort(leafPid);
    }
    killGroupBestEffort(child.pid);
    rmSync(dir, { recursive: true, force: true });
  });

  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });

  let sawFirstChunk = false;
  let closedAt = 0;
  child.stdout.once('data', () => {
    sawFirstChunk = true;
    closedAt = Date.now();
    child.stdout.destroy();
  });

  const { code, signal } = await new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve, reject) => {
    const timer = setTimeout(() => {
      killGroupBestEffort(child.pid);
      reject(new Error('spawnScriptStreaming hung after stdout closed'));
    }, 45_000);
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (exitCode, exitSignal) => {
      clearTimeout(timer);
      resolve({ code: exitCode, signal: exitSignal });
    });
  });

  assert.equal(sawFirstChunk, true);
  assert.equal(signal, null, `expected normal exit, got signal ${signal}; stderr=${stderr}`);
  assert.equal(code, 0, `expected exit 0, got ${code}; stderr=${stderr}`);
  assert.equal(stderr, '', `expected clean stderr, got: ${stderr}`);
  assert.equal(existsSync(marker), true, 'expected finally cleanup to run');
  assert.equal(readFileSync(marker, 'utf8'), 'cleaned');
  assert.ok(
    Date.now() - closedAt < 5_000,
    `expected prompt exit after stdout closed, took ${Date.now() - closedAt}ms`,
  );
});

test('spawnScriptStreaming rethrows non-EPIPE stdout write errors instead of exiting 0', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'recipe-cli-stream-enospc-'));
  const leafPidFile = path.join(dir, 'leaf.pid');
  const leafScript = `
    require('node:fs').writeFileSync(${JSON.stringify(leafPidFile)}, String(process.pid));
    setInterval(() => process.stdout.write("tick\\n"), 20);
  `;
  const script = `
    import { spawnScriptStreaming } from './src/harness/shared.ts';
    setTimeout(() => {
      process.stdout.emit('error', Object.assign(new Error('write ENOSPC'), { code: 'ENOSPC' }));
    }, 150);
    (async () => {
      try {
        await spawnScriptStreaming(process.execPath, ['-e', ${JSON.stringify(leafScript)}], ${JSON.stringify(dir)}, {
          forward: 'original',
          capture: false,
        });
        process.exitCode = 0;
      } catch (err) {
        process.stderr.write(String(err?.message || err));
        process.exitCode = 42;
      }
    })();
  `;

  const child = spawn(tsxBin, ['-e', script], {
    cwd: packageDir,
    env: { ...process.env, TSX_TSCONFIG_PATH: tsconfigPath },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });

  t.after(() => {
    if (existsSync(leafPidFile)) {
      const leafPid = Number(readFileSync(leafPidFile, 'utf8').trim());
      killGroupBestEffort(leafPid);
    }
    killGroupBestEffort(child.pid);
    rmSync(dir, { recursive: true, force: true });
  });

  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.stdout.resume();

  const { code, signal } = await new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve, reject) => {
    const timer = setTimeout(() => {
      killGroupBestEffort(child.pid);
      reject(new Error('spawnScriptStreaming hung on non-EPIPE error'));
    }, 45_000);
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (exitCode, exitSignal) => {
      clearTimeout(timer);
      resolve({ code: exitCode, signal: exitSignal });
    });
  });

  assert.equal(signal, null);
  assert.equal(code, 42, `expected rejection exit 42, got ${code}; stderr=${stderr}`);
  assert.match(stderr, /write ENOSPC/);
});
