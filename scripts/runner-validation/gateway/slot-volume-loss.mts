// Opt-in macOS proof: the disk under a remote node's slots goes away and comes back.
// Owns a temporary APFS image, gateway, node, tmux server and scripted workers. No model.
// Run: TSX_TSCONFIG_PATH=services/gateway/tsconfig.json node --import tsx scripts/runner-validation/gateway/slot-volume-loss.mts <evidence-directory>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { FleetStatus, Run, SlotStatus } from '../../../packages/protocol/src/index.js';
import { PIPE_PROJECT, pipeRunParams, projectPacks, SEED, slotCli } from '../canary/fixtures.mjs';
import { cleanupOnExit, poll, startReaper } from '../lib/isolated-stack.mjs';
import { startRemoteNodeStack } from '../lib/remote-node-stack.mjs';

assert.equal(process.platform, 'darwin', 'This opt-in proof needs macOS hdiutil');
const root = fileURLToPath(new URL('../../../', import.meta.url));
const evidence = path.resolve(process.argv[2] ?? '/tmp/slot-volume-loss-proof');
await mkdir(evidence, { recursive: true });
const scratch = await mkdtemp('/tmp/slot-volume-loss-');
const image = path.join(scratch, 'proof.dmg');
const mount = `/Volumes/farmslot-slot-volume-${process.pid}`;
const [busy, idle, elsewhere] = [1, 2, 3].map((n) => `${PIPE_PROJECT}-${n}`) as [
  string,
  string,
  string,
];
const onVolume = [busy, idle];

/** hdiutil answers "Resource busy" for a moment while macOS still settles another image. */
const disk = (...args: string[]) =>
  poll(
    `hdiutil ${args[0]}`,
    async () => {
      try {
        execFileSync('hdiutil', args, { encoding: 'utf8', stdio: 'pipe' });
        return true;
      } catch (error) {
        if (error instanceof Error && error.message.includes('Resource busy')) return undefined;
        throw error;
      }
    },
    20_000,
  );
const attach = () => disk('attach', '-nobrowse', '-mountpoint', mount, image);
const detach = () => disk('detach', '-force', mount);

const reaper = startReaper();
reaper.command(['hdiutil', 'detach', '-force', mount], process.env);
reaper.path(scratch);
let stack: Awaited<ReturnType<typeof startRemoteNodeStack>> | undefined;
let attached = false;
const cleanup = cleanupOnExit(async () => {
  const errors = stack ? await stack.cleanup() : [];
  if (attached) await detach();
  await rm(scratch, { recursive: true, force: true });
  reaper.done();
  assert.deepEqual(errors, []);
});

const gatewayLog = (generation: number) =>
  readFileSync(path.join(evidence, `gateway-${generation}.log`), 'utf8');
/** What one gateway logged about the lost volume: a single line, and no raw failure of its paths. */
const outageLog = (text: string) => {
  const lines = text.split('\n');
  const storage = lines.filter((line) => line.includes('[storage]'));
  const raw = lines.filter(
    (line) => /Traceback|FileNotFoundError|rm -rf/.test(line) || /ENOENT.*\/Volumes\//.test(line),
  );
  assert.equal(storage.length, 1, `One line for the lost volume: ${storage.join(' | ')}`);
  assert.deepEqual(raw, []);
  return lines.filter((line) => onVolume.some((id) => line.includes(id)) || line.includes(mount));
};
const receipt: Record<string, unknown> = {};

try {
  await disk('create', '-size', '256m', '-fs', 'APFS', '-volname', path.basename(mount), image);
  await attach();
  attached = true;
  stack = await startRemoteNodeStack({
    root,
    evidence,
    machine: 'proof-node',
    slots: [busy, idle, elsewhere],
    slotRepoAt: (slotId) => (onVolume.includes(slotId) ? path.join(mount, slotId) : undefined),
    projects: (holds) => projectPacks(holds).filter((pack) => pack.name === PIPE_PROJECT),
    seeds: { [PIPE_PROJECT]: SEED },
    slotFiles: slotCli(root),
    cliSnapshots: path.resolve(process.argv[3] ?? path.join(evidence, 'cli-snapshots')),
    ownerTag: 'slot-volume-loss',
    reaper,
    log: async (event, detail) => console.log(event, JSON.stringify(detail ?? {})),
  });
  const { call, holds } = stack;
  const slotsNow = async (ids: string[]): Promise<SlotStatus[]> => {
    const { fleet } = await call<{ fleet: FleetStatus }>('fleet.status', {});
    return ids.map((id) => fleet.slots.find(({ slot }) => slot === id)!);
  };
  const getRun = async (runId: string) => (await call<{ run: Run }>('run.get', { runId })).run;
  const stepStatus = (run: Run, name: string) =>
    run.steps.find((step) => step.name === name)?.status;
  const startMonitored = async (slotId: string): Promise<Run> => {
    const { run } = await call<{ run: Run }>('run.create', pipeRunParams(slotId));
    return poll(
      `${slotId} worker to be monitored`,
      async () => {
        const current = await getRun(run.id);
        assert.notEqual(current.status, 'failed', current.error ?? undefined);
        return stepStatus(current, 'monitor') === 'running' ? current : undefined;
      },
      180_000,
    );
  };
  const liveWorkers = (slotId: string) => stack!.panes(slotId).filter((pane) => !pane.dead).length;

  await writeFile(path.join(holds, 'worker'), 'hold');
  // No reviewer reaches its model, should a run get that far before it is cancelled.
  await writeFile(path.join(holds, 'review'), 'swallow');
  await writeFile(path.join(holds, 'monitoring'), 'ready');
  const lostRun = await startMonitored(busy);
  assert(liveWorkers(busy) > 0, 'The run needs a live worker before its disk goes away');

  // ---- the disk goes away under a working run
  const beforeLoss = gatewayLog(1).length;
  const detachAt = Date.now();
  await detach();
  const lostAt = Date.now();
  receipt.detachMs = lostAt - detachAt;
  attached = false;
  const unavailable = await poll(
    'slots on the volume to become unavailable',
    async () => {
      const slots = await slotsNow(onVolume);
      return slots.every((slot) => !slot.dispatchable) ? slots : undefined;
    },
    15_000,
  );
  receipt.unavailableAfterMs = Date.now() - lostAt;
  for (const slot of unavailable) {
    assert.equal(slot.enabled, false);
    assert.match(slot.repoBlocker ?? '', new RegExp(`${mount} is not mounted`));
  }
  receipt.reason = unavailable[0]!.repoBlocker;
  const failed = await poll(
    'the run on the lost volume to fail',
    async () => {
      const run = await getRun(lostRun.id);
      return run.status === 'failed' ? run : undefined;
    },
    15_000,
  );
  receipt.runFailedAfterMs = Date.now() - lostAt;
  receipt.runError = failed.error;
  assert.match(failed.error ?? '', /is not mounted/);
  await poll(
    'the worker on the lost volume to stop',
    async () => (liveWorkers(busy) === 0 ? true : undefined),
    60_000,
  );
  receipt.workerStoppedAfterMs = Date.now() - lostAt;

  // The run is off the slot at once; what needs the disk waits as the run's cleanup hold.
  const row = () =>
    (
      JSON.parse(readFileSync(path.join(stack!.fixture, '.farm-status.json'), 'utf8')) as {
        slots: Array<Record<string, unknown>>;
      }
    ).slots.find(({ slot }) => slot === busy)!;
  const heldForCleanup = () => {
    const { lifecycle, phase, current_run_id, cleanup_run_id } = row();
    return { lifecycle, phase, current_run_id, cleanup_run_id };
  };
  const hold = {
    lifecycle: 'held',
    phase: 'occupied',
    current_run_id: null,
    cleanup_run_id: lostRun.id,
  };
  await poll(
    'the failed run to leave the slot',
    async () => (row().current_run_id === null ? true : undefined),
    30_000,
  );
  receipt.slotFreedAfterMs = Date.now() - lostAt;
  assert.deepEqual(heldForCleanup(), hold);

  // ---- while it is away: no noise, no work, and the other slot still works
  for (let refresh = 0; refresh < 3; refresh++) await call('fleet.refresh', {});
  assert.deepEqual(heldForCleanup(), hold, 'A refresh keeps the cleanup hold');
  await assert.rejects(call('slot.prepare', { slotId: idle }), /is not mounted/);
  // A run that names the slot is refused when it looks for it, and waits for the operator.
  const { run: refused } = await call<{ run: Run }>('run.create', pipeRunParams(idle));
  const refusal = await poll(
    'a run on the unavailable slot to be refused',
    async () => {
      const current = await getRun(refused.id);
      return stepStatus(current, 'find-slot') === 'failed' ? current : undefined;
    },
    30_000,
  );
  receipt.dispatchRefusal = refusal.steps.find((step) => step.name === 'find-slot')?.detail;
  assert.match(String(receipt.dispatchRefusal), /is not mounted/);
  assert.equal(stepStatus(refusal, 'prepare'), 'pending', 'No prepare may be attempted');
  await call('run.cancel', { runId: refused.id });
  const unaffected = await startMonitored(elsewhere);
  await call('run.cancel', { runId: unaffected.id });
  receipt.outageLines = outageLog(gatewayLog(1).slice(beforeLoss));

  // ---- a gateway that starts during the outage learns it from the node
  await stack.restartGateway({});
  await poll(
    'the restarted gateway to see the missing volume',
    async () => ((await slotsNow(onVolume)).every((slot) => !slot.dispatchable) ? true : undefined),
    30_000,
  );

  await call('fleet.refresh', {});
  receipt.outageLinesAfterRestart = outageLog(gatewayLog(2));

  // ---- the disk comes back
  const backAt = Date.now();
  await attach();
  attached = true;
  await poll(
    'the slots to come back',
    async () => {
      const slots = await slotsNow(onVolume);
      receipt.returned = slots.map((slot) => ({
        slot: slot.slot,
        lifecycle: slot.lifecycle,
        phase: slot.phase,
        dispatchable: slot.dispatchable,
        repoBlocker: slot.repoBlocker,
        heldReason: slot.heldReason,
      }));
      return slots.every((slot) => slot.enabled && slot.dispatchable && slot.lifecycle === 'ready')
        ? true
        : undefined;
    },
    60_000,
  );
  receipt.readyAfterMs = Date.now() - backAt;
  const nextRun = await startMonitored(busy);
  await unlink(path.join(holds, 'worker'));
  await poll(
    'the next run to finish its work',
    async () => {
      const run = await getRun(nextRun.id);
      assert.notEqual(run.status, 'failed', run.error ?? undefined);
      return stepStatus(run, 'monitor') === 'done' ? true : undefined;
    },
    120_000,
  );
  await call('run.cancel', { runId: nextRun.id });
  receipt.nextRunFinishedItsWork = true;
  assert.equal(existsSync(path.join(holds, 'model-calls.log')), false, 'No model may be called');
  receipt.head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  receipt.passed = true;
  console.log('PASS the volume left and came back', JSON.stringify(receipt, null, 2));
} finally {
  await writeFile(path.join(evidence, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`);
  await cleanup();
}
