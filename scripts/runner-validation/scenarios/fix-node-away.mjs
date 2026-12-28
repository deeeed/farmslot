// A normal reviewed run whose worker is fixing when the gateway restarts, with its node away for
// longer than the 15 s REVIEW gives it. The worker reopens its fix meanwhile, so its new attempt
// exists only in the signal file. Recovery waits for the node, then resumes and completes that fix.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { reviewsOf } from './eval-fix-turn.mjs';

const fixOf = (run) => run.agentContexts?.find(({ role }) => role === 'review-fix');

export async function runScenario(c) {
  const hold = path.join(c.stack.holds, 'fix');
  await writeFile(hold, 'hold');
  await c.start({ runner: 'claude', model: 'haiku', scripted: undefined });
  const held = await c.wait('the worker holds its fix', async (run) => {
    await c.answer(run, true);
    return run.status === 'fixing' && Boolean(run.engineState.reviewFixRetry?.turnToken);
  });
  assert.equal(held.engineState.evalExperiment, undefined);
  const sentAt = fixOf(held).promptDeliveryStartedAt;
  const fix = fixOf(held);
  const signalFile = path.join(c.repo, fix.signalFile);
  const attemptOf = async () => JSON.parse(await readFile(signalFile, 'utf8')).attemptId;
  const before = await attemptOf();
  await c.stack.restartGateway({
    nodeAwayMs: 20_000,
    whileDown: async () => {
      execFileSync(
        path.join(path.dirname(signalFile), 'mark'),
        ['--checklist', 'REVIEW-FIX.md', '--signal', 'REVIEW-FIX-SIGNAL.json', 'start'],
        {
          cwd: c.repo,
          stdio: 'pipe',
          env: { ...process.env, FARMSLOT_HOME: path.join(c.stack.fixture, 'node-home') },
        },
      );
    },
  });
  const reopened = await attemptOf();
  assert.notEqual(reopened, before, 'the worker reopened its fix while nothing watched it');
  // The completion must find the attempt already taken over, so the fix stays held until then.
  await c.wait(
    'recovery takes over the reopened attempt',
    (run) => {
      assert.notEqual(run.status, 'review-failed', String(run.error));
      return fixOf(run).status === 'working' && fixOf(run).signalAttemptId === reopened;
    },
    15_000,
  );
  await rm(hold);

  const done = await c.wait('the resumed fix is re-reviewed', async (run) => {
    await c.answer(run, false);
    return run.steps.find(({ name }) => name === 'review')?.status === 'done';
  });
  const review = done.steps.find(({ name }) => name === 'review').outputs;
  assert.equal(review.verdict, 'pass', JSON.stringify(review));
  assert.equal(reviewsOf(done).length, 2, 'one review and one re-review');
  assert.equal(fixOf(done).promptDeliveryStartedAt, sentAt, 'no second send');
  assert.equal(fixOf(done).signalAttemptId, reopened);
}
