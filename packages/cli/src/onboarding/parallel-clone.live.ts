// Two `projectAdd` calls in separate processes, as two `farmslot project add` runs would be. Kept
// out of the default suite: each child loads the CLI cold through tsx. Run it with
//   cd packages/cli && TSX_TSCONFIG_PATH=tsconfig.json node --import tsx --test src/onboarding/parallel-clone.live.ts
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  assertDisjointSlots,
  bareRepo,
  readPoolAt,
  readStateAt,
  writePack,
  writeWorkspace,
} from './parallel-clone.test-support.js';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const tsxBin = join(packageDir, '../..', 'node_modules', '.bin', 'tsx');

/** A child still running when the test ends, on any path, is killed. */
function killOnTeardown(t: TestContext, child: ChildProcess): void {
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
}

/** Run `projectAdd` in its own process, as two `farmslot project add` invocations would. */
function addInChild(
  t: TestContext,
  ws: string,
  pack: string,
): Promise<{ code: number | null; out: string }> {
  const onboarding = join(packageDir, 'src', 'onboarding');
  const script = `
    (async () => {
      const { projectAdd } = await import(${JSON.stringify(join(onboarding, 'add.ts'))});
      const { workspaceAt } = await import(${JSON.stringify(join(onboarding, 'workspace.ts'))});
      const progress = { step: () => {}, info: (msg) => console.log(msg) };
      const ws = workspaceAt(${JSON.stringify(ws)});
      const result = await projectAdd(${JSON.stringify(pack)}, ws, progress, { noSetup: true });
      console.log('failures=' + result.failures.length);
    })().catch((error) => {
      console.error(error);
      process.exit(1);
    });
  `;
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(tsxBin, ['-e', script], {
      cwd: packageDir,
      env: { ...process.env, TSX_TSCONFIG_PATH: join(packageDir, 'tsconfig.json') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    killOnTeardown(t, child);
    let out = '';
    child.stdout.setEncoding('utf-8').on('data', (chunk: string) => (out += chunk));
    child.stderr.setEncoding('utf-8').on('data', (chunk: string) => (out += chunk));
    child.once('error', rejectRun);
    child.once('close', (code) => resolveRun({ code, out }));
  });
}

test('two concurrent project adds in separate processes serialize on the lock', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-pclone-dual-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = bareRepo(root);
  // Fixture sync holds the lock long enough that the other add must wait for it.
  const ws = writeWorkspace(root, 'sleep 0.3');
  writePack(join(root, 'pack-a'), 'team-a', 'a', 2, repo);
  writePack(join(root, 'pack-b'), 'team-b', 'b', 2, repo);

  const runs = await Promise.all([
    addInChild(t, ws.root, join(root, 'pack-a')),
    addInChild(t, ws.root, join(root, 'pack-b')),
  ]);
  for (const run of runs) {
    assert.equal(run.code, 0, run.out);
    assert.match(run.out, /failures=0/);
  }
  assert.equal(runs.filter((run) => /waiting for the lock: .*pid \d+/.test(run.out)).length, 1);

  assert.deepEqual(Object.keys(readStateAt(ws).packs).sort(), ['team-a', 'team-b']);
  assertDisjointSlots(readPoolAt(ws), ['m-a-1', 'm-a-2', 'm-b-1', 'm-b-2']);
});
