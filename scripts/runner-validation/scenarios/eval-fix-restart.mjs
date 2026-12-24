// The gateway restarts while an opted-in eval trial's worker is fixing. The turn ends there: nothing
// is sent or reviewed again, the first findings stand and the package finalizes with the reason.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { reviewsOf, startOptedTrial } from './eval-fix-turn.mjs';

export async function runScenario(c) {
  await startOptedTrial(c, { mode: 'scenario', scenario: 'late-ack', stepDelayMs: 1500 });
  const fixOf = (run) => run.agentContexts?.find(({ role }) => role === 'review-fix');
  await c.wait('the worker holds its fix', async (run) => {
    await c.answer(run, true);
    return fixOf(run)?.status === 'working' && Boolean(fixOf(run).promptDeliveryStartedAt);
  });
  const { fixTurn: before, fixTurnStartedAt } = (await c.get()).engineState.evalExperiment.blind;
  assert.ok(fixTurnStartedAt);
  assert.equal(before, undefined, 'the turn is still open when the gateway stops');
  const sentAt = fixOf(await c.get()).promptDeliveryStartedAt;
  await c.stack.restartGateway({});

  const done = await c.wait('the trial package finalizes', (run) => run.status === 'done');
  const { verdict, retryCount, reason } = done.steps.find(({ name }) => name === 'review').outputs;
  assert.equal(verdict, 'issues');
  assert.equal(retryCount, 0);
  assert.match(reason, /gateway restart/);
  assert.equal(reviewsOf(done).length, 1, 'no re-review');
  assert.equal(fixOf(done).promptDeliveryStartedAt, sentAt, 'no second send');
  assert.equal(fixOf(done).status, 'failed');
  const packaged = JSON.parse(await readFile(done.engineState.evalExperiment.packagePath, 'utf8'));
  assert.equal(packaged.status, 'final');
  assert.equal(packaged.fixTurn.verdict, 'issues');
  assert.match(packaged.fixTurn.reason, /gateway restart/);
  assert.equal(packaged.fixTurn.finalOutput, undefined);
}
