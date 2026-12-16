import assert from 'node:assert/strict';
import test from 'node:test';

import { createAcpPromptChain } from './acp-prompt-chain.js';

/** Drives the chain with prompts whose replies the test settles by hand. */
function harness() {
  const replies: { resolve(value: unknown): void; reject(error: unknown): void }[] = [];
  const log: unknown[][] = [];
  const chain = createAcpPromptChain({
    prompt: () => new Promise((resolve, reject) => replies.push({ resolve, reject })),
    closed: () => false,
    taken: (id) => log.push(['taken', id]),
    report: (event) => log.push([event.type, event.commandId, event.text, event.data]),
    finish: (outcome, tokens) => log.push(['finish', 'error' in outcome || outcome.result, tokens]),
    protocolFailure: (error) => log.push(['protocolFailure', String(error)]),
  });
  chain.start([]);
  chain.steer('s1', []);
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  return { chain, replies, log, settled };
}

const usage = (inputTokens: number) => ({
  inputTokens,
  outputTokens: 1,
  totalTokens: inputTokens + 1,
});
const reply = (input: number) => ({ stopReason: 'end_turn', usage: usage(input) });

test('the answered prompt hands the turn to the steer, and tokens add up', async () => {
  const { chain, replies, log, settled } = harness();
  replies[0]!.resolve(reply(10));
  await settled();
  assert.deepEqual(log, [['taken', 's1']]);
  assert.equal(chain.active(), true);
  replies[1]!.resolve(reply(5));
  await settled();
  assert.deepEqual(log.at(-1), [
    'finish',
    reply(5),
    { ...usage(15), outputTokens: 2, totalTokens: 17 },
  ]);
  assert.equal(chain.active(), false);
});

test('a steer answered before the prompt it joined is taken and the turn stays open', async () => {
  const { replies, log, settled } = harness();
  replies[1]!.resolve(reply(3));
  await settled();
  assert.deepEqual(log, [['taken', 's1']]);
  replies[0]!.resolve(reply(4));
  await settled();
  assert.deepEqual(log.at(-1)?.[2], { ...usage(7), outputTokens: 2, totalTokens: 9 });
});

test('an error from the handed-over prompt is reported, not dropped', async () => {
  const { replies, log, settled } = harness();
  replies[0]!.reject(new Error('upstream failed'));
  await settled();
  assert.deepEqual(log, [
    ['error', undefined, 'upstream failed', undefined],
    ['taken', 's1'],
  ]);
});

test('a refused steer reports steerReplayMissing and the running prompt still ends the turn', async () => {
  const { replies, log, settled } = harness();
  replies[1]!.reject(new Error('busy'));
  await settled();
  const refusal = 'The runner did not add the message to its turn: busy';
  const data = { steerReplayMissing: true, steerRefused: true };
  assert.deepEqual(log, [['error', 's1', refusal, data]]);
  replies[0]!.resolve(reply(1));
  await settled();
  assert.equal(log.at(-1)?.[0], 'finish');
});
