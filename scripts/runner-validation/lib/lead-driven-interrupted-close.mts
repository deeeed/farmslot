// A gateway that dies between recording a close and finishing it: the next close must finish the
// recorded one, not decide again on the half-changed checkout.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Run, RunCloseRecord } from '../../../packages/protocol/src/index.js';

import { alive, type IsolatedStackParts, poll } from './isolated-stack.mjs';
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
  idle: (slot: string) => Promise<unknown>;
}

/** The only work is a staged version: the files themselves are as committed. */
async function proveStagedOnlyKeep(proof: CloseProof, slot: string) {
  const run = await proof.begin(slot, 'Stage it only');
  await proof.ask(run.id, STAGE_ONLY);
  const record = await proof.close(run.id, '--keep');
  assert.equal(record.patchPath, undefined);
  assert.match(await saved(await proof.getRun(run.id), record.stagedPatchPath), /\+only-staged/);
  return record;
}

/**
 * A deletion that is only staged is work that a plain diff does not show. An ignored file whose
 * ignore rule goes away with the close is never saved or deleted: the close refuses.
 */
async function proveHiddenWork(proof: CloseProof, slot: string, repo: string) {
  const STAGE_DELETION = 'git rm -q --cached app.txt';
  const keep = await proof.begin(slot, 'Hide some work');
  await proof.ask(
    keep.id,
    `${STAGE_DELETION} && echo .env.local >> .gitignore && echo TOKEN=not-for-anyone > .env.local`,
  );
  const secret = path.join(repo, '.env.local');
  const before = git(repo, 'status', '--porcelain');
  for (const flags of [[], ['--keep'], ['--discard']])
    await assert.rejects(
      proof.close(keep.id, ...flags),
      /ignore rule of these paths[^]*\.env\.local/,
    );
  assert.equal(await readFile(secret, 'utf8'), 'TOKEN=not-for-anyone\n');
  assert.equal(git(repo, 'status', '--porcelain'), before, 'the checkout is as it was');
  await proof.ask(keep.id, 'rm .env.local');
  const kept = await proof.close(keep.id, '--keep');
  const closed = await proof.getRun(keep.id);
  assert.match(await saved(closed, kept.stagedPatchPath), /deleted file mode[^]*-hello/);
  const taskDir = path.dirname(closed.taskFile!);
  for (const file of await readdir(path.join(taskDir, 'artifacts')))
    if (/\.(diff|patch|txt)$/.test(file))
      assert.doesNotMatch(await saved(closed, `artifacts/${file}`), /not-for-anyone/);
  await proof.idle(slot);

  const drop = await proof.begin(slot, 'Drop a staged deletion');
  await proof.ask(drop.id, STAGE_DELETION);
  const { discardedFiles } = await proof.close(drop.id, '--discard');
  assert.deepEqual(discardedFiles, { count: 1, paths: ['app.txt'] });
  await proof.idle(slot);
  return { kept, discardedFiles };
}

/** A discard covers what the lead saw, not what the worker wrote while it stopped. */
async function proveLateWorkKept(proof: CloseProof, slot: string) {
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

/** Work a careless close would lose, one run after the other on one slot. */
export async function proveOddWork(proof: CloseProof, slot: string, repo: string) {
  const stagedOnly = await proveStagedOnlyKeep(proof, slot);
  await proof.idle(slot);
  const lateWork = await proveLateWorkKept(proof, slot);
  await proof.idle(slot);
  return { stagedOnly, lateWork, hiddenWork: await proveHiddenWork(proof, slot, repo) };
}

interface CrashStack {
  statusFile: string;
  projectFile: string;
  gatewayLog: string;
  parts: IsolatedStackParts;
  ask: (runId: string, command: string) => Promise<string>;
  restart: () => Promise<unknown>;
  idle: (slot: string) => Promise<unknown>;
}

interface CrashProof extends CrashStack {
  run: Run;
  repo: string;
  close: (...flags: string[]) => Promise<{ ok: boolean; data: any; error: string }>;
}

/** Closes whose gateway dies under them. */
export async function proveCrashes(
  stack: CrashStack & {
    begin: (slot: string, task: string) => Promise<Run>;
    repoOf: (slot: string) => string;
    close: (runId: string, ...flags: string[]) => ReturnType<CrashProof['close']>;
  },
) {
  const start = async (slot: string, task: string): Promise<CrashProof> => {
    const run = await stack.begin(slot, task);
    return {
      ...stack,
      run,
      repo: stack.repoOf(slot),
      close: (...flags) => stack.close(run.id, ...flags),
    };
  };
  const interrupted = await proveInterruptedClose(await start('lead-4', 'Survive a crash'));
  const prIntent = await provePrIntentKept(await start('lead-5', 'Keep the PR'));
  return { interrupted, prIntent };
}

const leadState = (run: Run) => run.engineState?.interactiveDev;

/**
 * Stops the gateway four times during one `--keep`: before the checkout is read again, twice while
 * Git restores a file (its command ends with the gateway once, and outlives it once), and after
 * the checkout was settled while the run itself is being ended. In between, one attempt fails
 * halfway through dropping the files. Only the first attempt names the choice.
 */
async function proveInterruptedClose(proof: CrashProof): Promise<RunCloseRecord> {
  const { repo, parts, close, gatewayLog, statusFile } = proof;
  const runId = proof.run.id;
  const getRun = async () => (await parts.connection!.call<{ run: Run }>('run.get', { runId })).run;
  await proof.ask(
    runId,
    `git checkout -q -b feat/crash && echo kept > app.txt && ${COMMIT} kept && ${STAGE_ONLY} && ` +
      `echo '{"name":"edited"}' > package.json && echo loose > loose.txt && ` +
      'mkdir stuck && echo stuck > stuck/file.txt',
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
  const otherChoice = async () => {
    const changed = await close('--discard');
    assert(!changed.ok);
    assert.match(changed.error, /already chose --keep/);
  };
  await otherChoice();

  // One file goes, the locked one stays, and the close fails between the two.
  const locked = path.join(repo, 'stuck');
  await chmod(locked, 0o555);
  const generation = (await getRun()).engineState?.generation ?? 0;
  const failing = close();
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
  assert.match(failed.error, /stuck/);
  assert(!existsSync(path.join(repo, 'loose.txt')) && existsSync(path.join(locked, 'file.txt')));
  await chmod(locked, 0o755);
  // Nobody decided about work that is newer than the recorded choice.
  const newer = path.join(repo, 'newer.txt');
  await writeFile(newer, 'newer\n');
  const refused = await close();
  assert(!refused.ok);
  assert.match(refused.error, /changed after the close stopped halfway/);
  assert.equal(await readFile(newer, 'utf8'), 'newer\n');
  await rm(newer);

  // Restoring package.json waits for `go`, as a large checkout would.
  const inGit = (file: string) => path.join(repo, '.git', file);
  const [reached, go] = [inGit('reached'), inGit('go')];
  const wait = `touch '${reached}'; n=0; while [ ! -e '${go}' ] && [ $n -lt 900 ]; do sleep 0.1; n=$((n+1)); done; cat`;
  git(repo, 'config', 'filter.slow.smudge', wait);
  git(repo, 'config', 'filter.slow.clean', 'cat');
  await writeFile(inGit('info/attributes'), 'package.json filter=slow\n');
  const fenceOf = async (): Promise<{ run_id: string; token: string } | undefined> => {
    const { slots } = JSON.parse(await readFile(statusFile, 'utf8'));
    return slots.find((row: { slot: string }) => row.slot === proof.run.slotId).close_fence;
  };
  const cutOffRestore = async (cleanup: 'dies' | 'goes on') => {
    let early: string | undefined;
    const cut = close().then((result) => {
      early = JSON.stringify(result);
      return result;
    });
    await poll(
      'Git to restore a file',
      async () => {
        assert(!early, `the close ended first: ${early}`);
        return existsSync(reached) || undefined;
      },
      60_000,
      20,
    );
    await crashGateway(parts);
    assert(!(await cut).ok, 'the close was cut off');
    const { token } = (await fenceOf())!;
    const lock = await readFile(inGit(`farmslot-close-${token}.json`), 'utf8');
    const { pid, group }: { pid: number; group: number } = JSON.parse(lock);
    if (cleanup === 'dies') process.kill(-group, 'SIGKILL');
    await poll(
      'the cleanup',
      async () => alive(pid) === (cleanup === 'goes on') || undefined,
      5000,
    );
    await rm(reached);
    await proof.restart();
    await leftAlone();
    assert.equal((await fenceOf())?.token, token, 'the fence outlives the gateway');
    return pid;
  };
  await cutOffRestore('dies');
  // The killed Git left its lock, which counts as abandoned after half a minute.
  const past = new Date(Date.now() - 60_000);
  await utimes(inGit('index.lock'), past, past);

  const pid = await cutOffRestore('goes on');
  const settling = new RegExp(`being settled by the close of run ${runId} \\(process ${pid}\\)`);
  await assert.rejects(parts.connection!.call('slot.release', release), settling);
  const early = await close();
  assert(!early.ok);
  assert.match(early.error, settling);
  await writeFile(go, '');
  await poll('the cleanup to end', async () => !alive(pid) || undefined, 30_000, 50);
  assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD', 'it left the branch');
  await leftAlone();
  await otherChoice();

  // On disk, so the retry has only the run left to end. The fence is still up at that moment.
  const fixture = path.dirname(path.dirname(path.dirname(proof.projectFile)));
  const runFile = path.join(fixture, 'runs', `${runId}.json`);
  const settled = () => readFileSync(runFile, 'utf8').includes('"checkoutSettled"');
  await cutOff('the checkout to be settled', [], settled);
  assert.equal((await fenceOf())?.run_id, runId, 'the gateway died before it cleared the fence');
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
  await proof.idle(proof.run.slotId!);
  assert.equal((await fenceOf()) ?? null, null, 'the slot is free again');
  const patch = await saved(run, record.patchPath);
  for (const line of [/\+loose/, /\+stuck/, /\+\{"name":"edited"\}/]) assert.match(patch, line);
  assert.match(await saved(run, record.stagedPatchPath), /\+only-staged/);
  return record;
}

/** The PR and the choice are on disk before the worker stops; a dead close holds no slot. */
async function provePrIntentKept(proof: CrashProof) {
  const { run, parts, close } = proof;
  const getRun = async () =>
    (await parts.connection!.call<{ run: Run }>('run.get', { runId: run.id })).run;
  await proof.ask(run.id, 'echo draft > draft.txt');
  const pack = JSON.parse(await readFile(proof.projectFile, 'utf8'));
  await writeFile(proof.projectFile, JSON.stringify({ ...pack, ci: { repo: 'example/proof' } }));
  const cut = close('--keep', '--pr', '7');
  await poll(
    'the close to start',
    async () => leadState(await getRun())?.closeStartedAt || undefined,
    60_000,
    20,
  );
  await crashGateway(parts);
  assert(!(await cut).ok);
  await proof.restart();
  const state = leadState(await getRun());
  assert.equal(state?.close, undefined, 'the close stopped before it recorded a result');
  assert.equal(state?.closeIntent?.prRef, 'example/proof#7');
  assert.equal(state?.closeIntent?.unsavedWork, 'keep');
  const other = await close('--pr', '8');
  assert(!other.ok);
  assert.match(other.error, /already chose --keep with --pr example\/proof#7/);
  const slotId = run.slotId!;
  await parts.connection!.call('slot.release', { slotId, forceReset: true, expectedRunId: run.id });
  await proof.idle(slotId);
  return state?.closeIntent;
}
