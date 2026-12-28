// A drained gateway restart while an opted-in eval trial's worker is fixing. The fix never blocks the
// drain, and the restarted gateway resumes it once the node is back: the findings are not sent again, the same judge
// re-reviews, and the package keeps the output the resumed turn left.
import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { reviewsOf, startOptedTrial } from './eval-fix-turn.mjs';

export async function runScenario(c) {
  // The Claude fixture confirms each prompt through its hooks, and holds its fix on this marker.
  const hold = path.join(c.stack.holds, 'fix');
  await writeFile(hold, 'hold');
  await startOptedTrial(c, { runner: 'claude', model: 'haiku', scripted: undefined });
  const fixOf = (run) => run.agentContexts?.find(({ role }) => role === 'review-fix');
  const held = await c.wait('the worker holds its fix', async (run) => {
    await c.answer(run, true);
    return run.status === 'fixing' && Boolean(run.engineState.reviewFixRetry?.turnToken);
  });
  const { blind } = held.engineState.evalExperiment;
  assert.ok(blind.fixTurnStartedAt);
  assert.equal(blind.fixTurn, undefined, 'the turn is open when the gateway stops');
  const { promptDeliveryStartedAt: sentAt, promptAcceptance } = fixOf(held);

  // The review stays counted until the accepted turn is on disk, a moment after it is published.
  // The held fix cannot end, so only leaving the census drains the gateway.
  let drain = await c.call('gateway.drain', { action: 'begin' });
  for (const until = Date.now() + 5_000; !drain.drained && Date.now() < until; ) {
    await sleep(50);
    drain = await c.call('gateway.drain', { action: 'status' });
  }
  assert.deepEqual(drain.blocking, [], 'a worker applying fixes never blocks a drain');
  assert.equal(drain.drained, true);
  assert.equal(fixOf(await c.get()).status, 'working', 'the fix is still running');
  // Longer than the 15 s REVIEW gives an absent node.
  await c.stack.restartGateway({ nodeAwayMs: 20_000 });
  await rm(hold);

  const done = await c.wait('the resumed trial finalizes', async (run) => {
    await c.answer(run, false);
    if (fixOf(run)?.status === 'working')
      assert.equal(fixOf(run).promptDeliveryStartedAt, sentAt, 'no second send');
    return run.status === 'done';
  });
  const review = done.steps.find(({ name }) => name === 'review').outputs;
  assert.equal(review.verdict, 'pass', JSON.stringify(review));
  assert.equal(review.retryCount, 1, 'the resumed round is charged once');
  assert.deepEqual(
    review.attempts.map(({ verdict }) => verdict),
    ['issues', 'pass'],
  );
  const reviews = reviewsOf(done);
  assert.equal(reviews.length, 2, 'one judge and one re-review');
  assert.equal(new Set(reviews.map(({ reviewId }) => reviewId)).size, 1, 'the same judge lineage');
  assert.equal(fixOf(done).promptDeliveryStartedAt, sentAt, 'no second send');
  assert.equal(fixOf(done).promptAcceptance.turnToken, promptAcceptance.turnToken);
  const after = done.engineState.evalExperiment.blind;
  assert.deepEqual(after.firstOutput, blind.firstOutput, 'the first output did not move');
  // One fix commit on top of the first output: the worker did the round once.
  assert.equal(c.git('rev-list', '--count', `${blind.firstOutput.headSha}..HEAD`), '1');
  const packaged = JSON.parse(await readFile(done.engineState.evalExperiment.packagePath, 'utf8'));
  assert.equal(packaged.status, 'final');
  assert.equal(packaged.fixTurn.verdict, 'pass');
  assert.equal(packaged.fixTurn.reason, undefined);
  assert.equal(packaged.fixTurn.finalOutput.headSha, c.git('rev-parse', 'HEAD'));
}
