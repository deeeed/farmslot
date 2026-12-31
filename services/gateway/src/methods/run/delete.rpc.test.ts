process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { Run } from '@farmslot/protocol';
import {
  materializeRunBundle,
  openRunBundleStore,
  type RunBundleStore,
} from '@farmslot/run-bundle';

const home = mkdtempSync(path.join(tmpdir(), 'run-delete-rpc-'));
// The bundle store, its settings and the archive root all resolve under this home.
process.env.FARMSLOT_HOME = home;

await import('../../runtime/mock-pty.test-support.js');
const { createRun, deleteRun, getRun, persistRunNow, runsDirectory, updateRun } =
  await import('../../runs/store.js');
const { runBundleHome } = await import('../../run-completion/retained-artifacts.js');
const { createGatewayAuthRuntime, initializeGatewayIdentity } =
  await import('../../security/auth.js');
const { createWebSocketServer, resetServerGlobalsForTests } = await import('../../server.js');

const bin = fileURLToPath(new URL('../../../../../packages/cli/bin/farmslot.mjs', import.meta.url));
const server = createServer();
let url = '';
let store: RunBundleStore;
let closeSockets = async () => {};

before(async () => {
  assert.equal(runBundleHome(), home);
  resetServerGlobalsForTests();
  const auth = createGatewayAuthRuntime({
    FARMSLOT_HOME: home,
    FARMSLOT_GATEWAY_AUTH_MODE: 'none',
  });
  initializeGatewayIdentity(auth, { host: '127.0.0.1' });
  const wss = createWebSocketServer(server, auth);
  closeSockets = async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  };
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  url = `ws://127.0.0.1:${address.port}`;
  store = await openRunBundleStore({ runsDir: runsDirectory(), home, create: true });
});

after(async () => {
  await closeSockets();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  resetServerGlobalsForTests();
  rmSync(home, { recursive: true, force: true });
});

/** The installed command as an operator runs it, against the gateway above. */
function cli(...args: string[]) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(
      process.execPath,
      [bin, '--url', url, ...args],
      { env: { ...process.env, FARMSLOT_HOME: home }, timeout: 15_000 },
      (error, stdout, stderr) =>
        resolve({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr }),
    );
    child.stdin?.end();
  });
}

async function endedRun(t: test.TestContext, changes: Partial<Run> = {}): Promise<Run> {
  const run = createRun({ flowType: 'dev', project: 'run-delete', ticketOrPr: 'DELETE-1' });
  updateRun(run.id, { status: 'done', completedAt: new Date().toISOString(), ...changes });
  await persistRunNow(run);
  t.after(async () => {
    if (!getRun(run.id)) return;
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
  });
  return getRun(run.id)!;
}

/** Retain one report for `run` the way a finished run does, and return its directory. */
async function retain(run: Run, body: string): Promise<string> {
  const taskDir = path.join(home, 'tasks', run.id);
  await mkdir(path.join(taskDir, 'artifacts'), { recursive: true });
  await writeFile(path.join(taskDir, 'artifacts/report.md'), body);
  const { ref } = await materializeRunBundle({
    store,
    farmslotRoot: home,
    run: { ...run, taskFile: path.join(taskDir, 'TASK.md') },
    taskDir,
    artifacts: [
      {
        path: 'artifacts/report.md',
        purpose: 'report',
        sha256: createHash('sha256').update(body).digest('hex'),
        sizeBytes: Buffer.byteLength(body),
      },
    ],
    manifestDigest: 'digest',
    captureKey: `capture-${run.id}`,
    commit: async (artifactBundle) => {
      updateRun(run.id, { artifactBundle });
    },
  });
  return path.join(store.root, 'sha256', ref.bundleDigest);
}

test('run delete previews, refuses without --yes, then deletes the run and its bundle', async (t) => {
  const run = await endedRun(t, { status: 'failed' });
  const bystander = await endedRun(t);
  const directory = await retain(run, 'only this run reads me'.repeat(100));
  const other = await retain(bystander, 'another run reads me');
  // A bundle no run references belongs to hourly housekeeping, not to this command.
  const stray = await retain(bystander, 'nobody references me any more');
  updateRun(bystander.id, {
    artifactBundle: {
      ...getRun(bystander.id)!.artifactBundle!,
      bundleDigest: path.basename(other),
    },
  });

  const [preview, unconfirmed] = await Promise.all([
    cli('run', 'delete', run.id, '--dry-run'),
    cli('--json', 'run', 'delete', run.id),
  ]);
  assert.equal(preview.code, 0, preview.stderr);
  assert.deepEqual(JSON.parse(preview.stdout).data, {
    dryRun: true,
    runs: [{ runId: run.id, status: 'failed', ticketOrPr: 'DELETE-1' }],
  });
  assert.notEqual(unconfirmed.code, 0);
  assert.match(unconfirmed.stdout + unconfirmed.stderr, /CONFIRMATION_REQUIRED/);
  assert.ok(getRun(run.id));
  assert.ok(existsSync(directory));

  const deleted = await cli('run', 'delete', run.id, '--yes');
  assert.equal(deleted.code, 0, deleted.stderr);
  const { data } = JSON.parse(deleted.stdout);
  assert.deepEqual(data.deletedRunIds, [run.id]);
  assert.ok(data.bundles.reclaimedBytes > 0);
  assert.equal(getRun(run.id), undefined);
  assert.equal(existsSync(path.join(runsDirectory(), `${run.id}.json`)), false);
  assert.equal(existsSync(directory), false, 'its bundle is collected');
  assert.ok(existsSync(other) && existsSync(stray), 'no other bundle is');
});

test('several runs: active ones stay, and a bundle goes with its last reference', async (t) => {
  const first = await endedRun(t);
  const second = await endedRun(t);
  const reader = await endedRun(t);
  const active = await endedRun(t, { status: 'monitoring', completedAt: undefined });
  const own = await retain(first, 'first and second only');
  const shared = await retain(second, 'a surviving run reads this');
  updateRun(reader.id, { artifactBundle: getRun(second.id)!.artifactBundle });

  const missing = '11111111-2222-3333-4444-555555555555';
  const result = await cli(
    '--json',
    'run',
    'delete',
    first.id,
    second.id,
    active.id,
    missing,
    '--yes',
  );
  assert.equal(result.code, 1, 'runs the caller named are still there');
  const { data } = JSON.parse(result.stdout);
  assert.equal(data.deleted, 2);
  assert.deepEqual(data.deletedRunIds, [first.id, second.id]);
  assert.deepEqual(
    data.skipped.map((row: { runId: string }) => row.runId),
    [active.id, missing],
  );
  assert.ok(data.bundles.reclaimedBytes > 0);
  assert.equal(data.bundles.error, undefined);
  assert.ok(getRun(active.id) && getRun(reader.id));
  assert.equal(existsSync(own), false);
  assert.ok(existsSync(shared), 'a run that was not deleted still reads this bundle');
});
