// ADR-065 Amendment 15: a refused blind trial frees its slot only through one durable write of
// its failure, and no capture can replace its evidence once that failure decided to free it.
// Driven through the real run store, its write queue and run files, the real terminal router and
// real output captures; only the evidence copy and the teardown are stand-ins.
import assert from 'node:assert/strict';
import fsPromises, { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';

import {
  FLOW_STEPS,
  isCompletionPrerequisiteFailure,
  PipelineSteps as S,
  type RetainedTrialEvidence,
  type Run,
} from '@farmslot/protocol';

const root = await mkdtemp(path.join(os.tmpdir(), 'refused-trial-settlement-'));
process.env.FARMSLOT_RUNS_DIR = path.join(root, 'runs');
process.env.FARMSLOT_HOME = path.join(root, 'home');
await mkdir(process.env.FARMSLOT_HOME, { recursive: true });
after(() => rm(root, { recursive: true, force: true }));

await import('../runtime/mock-pty.test-support.js');

/** The output a trial's evidence copy verified, as the real copy records it. */
const keptEvidence = (run: Run | undefined): RetainedTrialEvidence | undefined =>
  run?.output?.artifactBundle && {
    capturedAt: run.output.capturedAt,
    manifestDigest: run.output.manifestDigest,
    bundleDigest: run.output.artifactBundle.bundleDigest,
  };
const store = await import('../runs/store.js');
/** Runs once the evidence copy verified its output, before the failure is decided. */
let afterEvidenceCopy: () => Promise<void> = async () => {};
const trialRefusal = await import('./trial-completion-refusal.js');
mock.module('./trial-completion-refusal.js', {
  namedExports: {
    ...trialRefusal,
    trialEvidenceRetained: async (id: string) => {
      const kept = keptEvidence(store.getRun(id));
      await afterEvidenceCopy();
      return kept;
    },
  },
});
const { captureRunOutput } = await import('../run-completion/output.js');
const { routeRunTransition } = await import('../run-lifecycle/transition-router.js');
const { terminalTransitionDeps } = await import('../run-lifecycle/terminal-transition.js');
const { DeterministicGateBlockedError } = await import('../tasks/worker-terminal-contract.js');
const { createRefusedCompletion } = await import('./refused-completion.js');
const { reconcileOrphanedSlots } = await import('./recovery.js');

const SLOT = 'trial-slot';
/** The status on disk each time the worker or slot was stopped. */
let stoppedWithDisk: string[] = [];
const runFile = (id: string) => path.join(process.env.FARMSLOT_RUNS_DIR!, `${id}.json`);
const diskStatus = async (id: string) =>
  (JSON.parse(await readFile(runFile(id), 'utf8')) as Run).status;
const stop = async (run: Run) => {
  stoppedWithDisk.push(await diskStatus(run.id));
};
const shared = { settleBacklog: async () => {}, tickWorkGraph: async () => {}, emit: () => {} };
const refused = createRefusedCompletion({
  transition: async (request) => {
    await routeRunTransition(
      { kind: request.kind, runId: request.runId, actor: request.actor },
      terminalTransitionDeps(request),
    );
  },
  takeRelease: () => undefined,
  freeSlot: () => ({ ...shared, cleanupEvalHarness: stop, cleanupSlot: null }),
  keepSlot: () => ({ ...shared, cleanupEvalHarness: null, cleanupSlot: null }),
  waitForSlotNode: async () => {},
});

/** Every run-file body the store writes, and what a write of a `failed` body does. */
let written: string[] = [];
let onFailedWrite: () => Promise<void> = async () => {};
/** The store fills up as soon as one write that says failed lands. */
let fillAfterFailure = false;
let diskFull = false;
const realWriteFile = fsPromises.writeFile;
fsPromises.writeFile = (async (...args: Parameters<typeof realWriteFile>) => {
  const [file, body] = args;
  // A run record's atomic write goes through `<id>.json.tmp.*` beside the record.
  if (
    typeof file !== 'string' ||
    path.dirname(file) !== process.env.FARMSLOT_RUNS_DIR ||
    !file.includes('.json.tmp.') ||
    typeof body !== 'string'
  )
    return realWriteFile(...args);
  if (diskFull) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  const status = (JSON.parse(body) as Run).status;
  if (status === 'failed') await onFailedWrite();
  await realWriteFile(...args);
  written.push(status);
  if (status === 'failed' && fillAfterFailure) diskFull = true;
}) as typeof realWriteFile;
syncBuiltinESMExports();
after(() => {
  fsPromises.writeFile = realWriteFile;
  syncBuiltinESMExports();
});

beforeEach(() => {
  stoppedWithDisk = [];
  written = [];
  onFailedWrite = async () => {};
  afterEvidenceCopy = async () => {};
  fillAfterFailure = false;
  diskFull = false;
});

/** A trial at COMPLETE with its output retained, a recording among it, on disk as it is. */
async function trialAtComplete(): Promise<Run> {
  const dir = await mkdtemp(path.join(root, 'task-'));
  await mkdir(path.join(dir, 'artifacts'));
  await writeFile(path.join(dir, 'artifacts/report.md'), '# Report\nDone.\n');
  await writeFile(path.join(dir, 'artifacts/recording.png'), 'recording bytes');
  const created = store.createRun({ flowType: 'dev', project: 'trial-proj', ticketOrPr: 'T-1' });
  store.updateRun(created.id, {
    status: 'completing',
    slotId: SLOT,
    taskFile: path.join(dir, 'TASK.md'),
    engineState: { generation: 1 },
    steps: FLOW_STEPS.dev.map((name, index) => ({
      name,
      status:
        index < FLOW_STEPS.dev.indexOf(S.COMPLETE)
          ? ('done' as const)
          : name === S.COMPLETE
            ? ('running' as const)
            : ('pending' as const),
    })),
  });
  await captureRunOutput(created.id, false);
  const run = store.getRun(created.id)!;
  await store.persistRunNow(run, 'fixture');
  assert.ok(keptEvidence(run), 'the output is retained');
  return run;
}

const refuse = (run: Run) =>
  refused.retain(
    run.id,
    1,
    S.COMPLETE,
    new DeterministicGateBlockedError('A deterministic check did not pass', [
      {
        code: 'deterministic-not-passed',
        prerequisite: 'deterministic',
        message: 'Step 4 did not pass.',
        actionId: 'hold',
      },
    ]),
  );

test('a store that fills right after the failure lands never shows it with the worker running', async () => {
  const run = await trialAtComplete();
  fillAfterFailure = true;
  await refuse(run).catch(() => {});
  diskFull = false;
  const disk = await diskStatus(run.id);
  assert.ok(
    stoppedWithDisk.length
      ? stoppedWithDisk.every((status) => status === 'failed')
      : disk !== 'failed',
    `disk says ${disk} after stops with ${JSON.stringify(stoppedWithDisk)}`,
  );
  assert.deepEqual(
    stoppedWithDisk,
    ['failed'],
    'the failure landed as its one write, then teardown',
  );
});

test('a failure that cannot be written keeps the trial, on disk and after a restart', async () => {
  const run = await trialAtComplete();
  onFailedWrite = async () => {
    throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  };
  await assert.rejects(refuse(run), /no space left/);
  assert.deepEqual(stoppedWithDisk, [], 'the worker and slot were never stopped');
  assert.equal(store.getRun(run.id)!.status, 'completing', 'memory shows what disk has');
  assert.equal(await diskStatus(run.id), 'completing');
  assert.equal(written.includes('failed'), false, 'no write recorded the failure');

  // A restart reads the run back from disk; its slot is still the trial's.
  onFailedWrite = async () => {};
  await store.loadAllRuns();
  assert.equal(store.getRun(run.id)!.status, 'completing');
  const resets: string[] = [];
  await reconcileOrphanedSlots({
    listRuns: (params) => store.listRuns(params),
    loadFleetStatus: async () => ({
      slots: [{ slot: SLOT, lifecycle: 'busy', phase: 'working', currentRunId: run.id }],
    }),
    isTerminalTeardownInFlight: () => false,
    readSlotField: async (_slot, field) => (field === 'current_run_id' ? run.id : null),
    getRun: (id) => store.getRun(id),
    updateRun: () => assert.fail('no run update expected'),
    resetSlot: async () => assert.fail('only conditional resets expected'),
    resetSlotIf: async (slot) => {
      resets.push(slot);
      return true;
    },
    updateSlotStatusIf: async () => false,
    broadcast: () => {},
    retryOccupiedRunSlot: async () => false,
    resumeInterruptedRecovery: () => {},
  });
  assert.deepEqual(resets, [], 'its live worker keeps the slot');
});

test('a snapshot that commits while the failure is being written cannot replace the evidence', async () => {
  const run = await trialAtComplete();
  const verified = keptEvidence(store.getRun(run.id));
  let writeFailure = () => {};
  const failureWriting = new Promise<void>((resolve) => (writeFailure = resolve));
  let finishWrite = () => {};
  const writeHeld = new Promise<void>((resolve) => (finishWrite = resolve));
  onFailedWrite = async () => {
    writeFailure();
    await writeHeld;
  };
  const settled = refuse(run);
  await failureWriting;
  // Sync artifacts, with a recording the trial's slot still has the only copy of.
  await writeFile(path.join(path.dirname(run.taskFile!), 'artifacts/later.png'), 'later bytes');
  // Refused at once: an accepted commit would instead queue behind the failure's write.
  let bound: NodeJS.Timeout | undefined;
  await assert.rejects(
    Promise.race([
      captureRunOutput(run.id, false),
      new Promise((_, reject) => {
        bound = setTimeout(() => reject(new Error('the snapshot waited to commit')), 2_000);
      }),
    ]).finally(() => clearTimeout(bound)),
    /freed trial keeps the output/,
  );
  assert.deepEqual(stoppedWithDisk, [], 'nothing stopped before the failure is on disk');
  finishWrite();
  await settled;
  assert.deepEqual(stoppedWithDisk, ['failed']);
  assert.deepEqual(keptEvidence(store.getRun(run.id)), verified, 'the verified output stays');
});

test('a snapshot that commits after the evidence copy, before the failure, keeps the trial held', async () => {
  const run = await trialAtComplete();
  afterEvidenceCopy = async () => {
    await writeFile(path.join(path.dirname(run.taskFile!), 'artifacts/later.png'), 'later bytes');
    await captureRunOutput(run.id, false);
  };
  await refuse(run);
  const current = store.getRun(run.id)!;
  assert.equal(current.status, 'failed');
  assert.equal(isCompletionPrerequisiteFailure(current), true, 'the worker and slot stay held');
  assert.deepEqual(stoppedWithDisk, []);
});
