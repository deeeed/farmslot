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

test('spawnScriptStreaming terminates long-running stdout leaf cleanly when stdout reader closes', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'recipe-cli-stream-epipe-'));
  const marker = path.join(dir, 'cleaned');
  const script = `
    import { writeFileSync } from 'node:fs';
    import { spawnScriptStreaming } from './src/harness/shared.ts';
    process.stdout.on('error', (err) => {
      if (err?.code === 'EPIPE') return;
      throw err;
    });
    const leaf = 'setInterval(() => process.stdout.write("line\\\\n".repeat(4000)), 10);';
    (async () => {
      try {
        const result = await spawnScriptStreaming(process.execPath, ['-e', leaf], ${JSON.stringify(dir)}, {
          forward: 'original',
          capture: false,
        });
        process.exitCode = result.status;
      } finally {
        writeFileSync(${JSON.stringify(marker)}, 'cleaned');
      }
    })();
  `;

  try {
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
        child.kill('SIGKILL');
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
