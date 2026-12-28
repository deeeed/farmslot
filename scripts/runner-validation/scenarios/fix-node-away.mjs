// A normal reviewed run whose worker is fixing when the gateway restarts, with its node away for
// longer than the 15 s REVIEW gives it. Recovery waits for the node, then resumes the same fix.
import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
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
  await c.stack.restartGateway({ nodeAwayMs: 20_000 });
  const returned = await c.get();
  assert.equal(returned.status, 'fixing', returned.error);
  await rm(hold);

  const done = await c.wait('the resumed fix is re-reviewed', async (run) => {
    await c.answer(run, false);
    return run.steps.find(({ name }) => name === 'review')?.status === 'done';
  });
  const review = done.steps.find(({ name }) => name === 'review').outputs;
  assert.equal(review.verdict, 'pass', JSON.stringify(review));
  assert.equal(reviewsOf(done).length, 2, 'one review and one re-review');
  assert.equal(fixOf(done).promptDeliveryStartedAt, sentAt, 'no second send');
}
