// A gateway that dies between recording a close and finishing it: the next close must finish the
// recorded one, not decide again on the half-changed checkout.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Run, RunCloseRecord } from '../../../packages/protocol/src/index.js';

import { type IsolatedStackParts, poll } from './isolated-stack.mjs';
import { git } from './lead-driven-fixture.mjs';

/** Kills the gateway without letting it settle anything. */
async function crashGateway(parts: IsolatedStackParts): Promise<void> {
  const { gateway } = parts;
  assert(gateway?.pid, 'the gateway runs');
  const exited = once(gateway, 'exit');
  process.kill(-gateway.pid, 'SIGKILL');
  parts.connection?.close();
  await exited;
}

const COMMIT = 'git -c user.name=W -c user.email=w@example.invalid commit -qam';
/** Stages a new version of app.txt and puts the file back, so only the index has it. */
const STAGE_ONLY =
  'echo only-staged > app.txt && git add app.txt && git show HEAD:app.txt > app.txt';

const saved = (run: Run, file: string | undefined) => {
  assert(file, 'the close saved this patch');
  return readFile(path.join(path.dirname(run.taskFile!), file), 'utf8');
};

interface CloseProof {
  begin: (slot: string, task: string) => Promise<Run>;
  ask: (runId: string, command: string) => Promise<string>;
  getRun: (runId: string) => Promise<Run>;
  close: (runId: string, ...flags: string[]) => Promise<RunCloseRecord>;
}

/** The only work is a staged version: the files themselves are as committed. */
export async function proveStagedOnlyKeep(proof: CloseProof, slot: string) {
  const run = await proof.begin(slot, 'Stage it only');
  await proof.ask(run.id, STAGE_ONLY);
  const record = await proof.close(run.id, '--keep');
  assert.equal(record.patchPath, undefined);
  assert.match(await saved(await proof.getRun(run.id), record.stagedPatchPath), /\+only-staged/);
  return record;
}

/** A discard covers what the lead saw, not what the worker wrote while it stopped. */
export async function proveLateWorkKept(proof: CloseProof, slot: string) {
  const run = await proof.begin(slot, 'Write until the end');
  await proof.ask(
    run.id,
    `git checkout -q -b feat/late && echo seen > app.txt && ${COMMIT} seen && ` +
      'mkdir -p .agent && echo unseen > .agent/late',
  );
  const record = await proof.close(run.id, '--discard');
  assert.equal(record.unsavedWork, 'keep');
  assert.equal(record.branchKept, true);
  assert.equal(record.discardedSha, undefined);
  assert.match(await saved(await proof.getRun(run.id), record.patchPath), /\+unseen/);
  return record;
}

const leadState = (run: Run) => run.engineState?.interactiveDev;

/**
 * Stops the gateway three times during one `--keep`: before the choice is recorded, after the
 * branch was left, and after the checkout was settled while the run itself is being ended. In
 * between, one attempt fails halfway through dropping the files.
 */
export async function proveInterruptedClose(proof: {
  run: Run;
  repo: string;
  gatewayLog: string;
  parts: IsolatedStackParts;
  ask: (runId: string, command: string) => Promise<string>;
  close: (...flags: string[]) => Promise<{ ok: boolean; data: any; error: string }>;
  restart: () => Promise<unknown>;
}): Promise<RunCloseRecord> {
  const { repo, parts, close, gatewayLog } = proof;
  const runId = proof.run.id;
  const getRun = async () => (await parts.connection!.call<{ run: Run }>('run.get', { runId })).run;
  await proof.ask(
    runId,
    `git checkout -q -b feat/crash && echo kept > app.txt && ${COMMIT} kept && ${STAGE_ONLY} && ` +
      `echo '{"name":"edited"}' > package.json && echo loose > loose.txt && ` +
      'mkdir locked && echo stuck > locked/file.txt',
  );
  const head = git(repo, 'rev-parse', 'HEAD');

  const cutOff = async (moment: string, flags: string[], reached: (run: Run) => boolean) => {
    const cut = close(...flags);
    await poll(
      moment,
      async () => {
        const run = await getRun();
        assert(!leadState(run)?.close?.closedAt, `the close finished before: ${moment}`);
        return reached(run) || undefined;
      },
      60_000,
      20,
    );
    await crashGateway(parts);
    assert(!(await cut).ok, 'the close was cut off');
    await proof.restart();
  };
  /** A recovered engine would end the run and free a checkout with work in it. */
  const leftAlone = async () => {
    assert.equal((await getRun()).status, 'monitoring');
    assert.doesNotMatch(await readFile(gatewayLog, 'utf8'), /starting run/);
  };

  await cutOff('the close to stop the worker', ['--keep'], (run) =>
    Boolean(
      leadState(run)?.closeStartedAt &&
      run.agentContexts?.every(({ nativeSession }) => !nativeSession || nativeSession.closedAt),
    ),
  );
  await leftAlone();
  assert.match(git(repo, 'status', '--porcelain'), /loose\.txt/, 'nothing was dropped yet');

  // The tracked edit goes, the locked file stays, and the close fails between the two.
  const locked = path.join(repo, 'locked');
  await chmod(locked, 0o555);
  const generation = (await getRun()).engineState?.generation ?? 0;
  const failing = close('--keep');
  await poll(
    'the close to hold the checkout',
    async () => ((await getRun()).engineState?.generation ?? 0) > generation || undefined,
    60_000,
    20,
  );
  const release = { slotId: proof.run.slotId, forceReset: true, expectedRunId: runId };
  await assert.rejects(
    parts.connection!.call('slot.release', release),
    /being settled by the close/,
  );
  const failed = await failing;
  assert(!failed.ok);
  assert.match(failed.error, /locked/);
  assert.equal(git(repo, 'status', '--porcelain'), '?? locked/');
  await chmod(locked, 0o755);
  // Nobody decided about work that is newer than the recorded choice.
  const newer = path.join(repo, 'newer.txt');
  await writeFile(newer, 'newer\n');
  const refused = await close();
  assert(!refused.ok);
  assert.match(refused.error, /changed after the close stopped halfway/);
  assert.equal(await readFile(newer, 'utf8'), 'newer\n');
  await rm(newer);

  await cutOff(
    'the close to leave the branch',
    [],
    (run) =>
      Boolean(leadState(run)?.close) && git(repo, 'rev-parse', '--abbrev-ref', 'HEAD') === 'HEAD',
  );
  await leftAlone();
  const changed = await close('--discard');
  assert(!changed.ok);
  assert.match(changed.error, /already chose --keep/);

  await cutOff('the checkout to be settled', [], (run) =>
    Boolean(leadState(run)?.close?.checkoutSettled),
  );
  const finished = await close();
  assert.doesNotMatch(await readFile(gatewayLog, 'utf8'), /starting run/);
  assert(finished.ok, finished.error);
  const record: RunCloseRecord = finished.data.close;
  assert.equal(record.branch, 'feat/crash');
  assert.equal(record.branchKept, true);
  assert.equal(record.headSha, head);
  assert.equal(git(repo, 'rev-parse', 'feat/crash'), head, 'the kept branch is still there');
  const run = await getRun();
  assert.equal(run.status, 'done');
  const patch = await saved(run, record.patchPath);
  for (const line of [/\+loose/, /\+stuck/, /\+\{"name":"edited"\}/]) assert.match(patch, line);
  assert.match(await saved(run, record.stagedPatchPath), /\+only-staged/);
  return record;
}
