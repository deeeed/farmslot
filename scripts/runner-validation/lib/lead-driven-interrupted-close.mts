// A gateway that dies between recording a close and finishing it: the next close must finish the
// recorded one, not decide again on the half-changed checkout.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { Run, RunCloseRecord } from '../../../packages/protocol/src/index.js';

import { type IsolatedStackParts, poll } from './isolated-stack.mjs';
import { git } from './lead-driven-fixture.mjs';

/** Kills the gateway without letting it settle anything. */
export async function crashGateway(parts: IsolatedStackParts): Promise<void> {
  const { gateway } = parts;
  assert(gateway?.pid, 'the gateway runs');
  const exited = once(gateway, 'exit');
  process.kill(-gateway.pid, 'SIGKILL');
  parts.connection?.close();
  await exited;
}

const leadState = (run: Run) => run.engineState?.interactiveDev;

/**
 * Stops the gateway three times during one `--keep`: before the choice is recorded, after the
 * branch was left, and after the checkout was settled while the run itself is being ended.
 */
export async function proveInterruptedClose(proof: {
  run: Run;
  repo: string;
  gatewayLog: string;
  ask: (command: string) => Promise<string>;
  getRun: () => Promise<Run>;
  close: (...flags: string[]) => Promise<{ ok: boolean; data: any; error: string }>;
  crash: () => Promise<void>;
  restart: () => Promise<unknown>;
}): Promise<RunCloseRecord> {
  const { repo, ask, close, getRun, gatewayLog } = proof;
  const commit = 'git -c user.name=W -c user.email=w@example.invalid commit -qam';
  // app.txt is staged and then put back, so only the index has its new version.
  await ask(
    `git checkout -q -b feat/crash && echo kept > app.txt && ${commit} kept && ` +
      'echo only-staged > app.txt && git add app.txt && git show HEAD:app.txt > app.txt && echo loose > loose.txt',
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
    await proof.crash();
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

  await cutOff(
    'the close to leave the branch',
    ['--keep'],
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
  const taskDir = path.dirname(run.taskFile!);
  assert.match(await readFile(path.join(taskDir, record.patchPath!), 'utf8'), /\+loose/);
  assert.match(
    await readFile(path.join(taskDir, record.stagedPatchPath!), 'utf8'),
    /\+only-staged/,
  );
  return record;
}
