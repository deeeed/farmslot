import assert from 'node:assert/strict';
import test from 'node:test';

import { createAcpPromptChain } from './acp-prompt-chain.js';

/** Drives the chain with prompts whose replies the test settles by hand. */
function harness() {
  const replies: { resolve(value: unknown): void; reject(error: unknown): void }[] = [];
  const log: unknown[][] = [];
  const chain = createAcpPromptChain({
    prompt: () =>
      new Promise((resolve, reject) => {
        replies.push({ resolve, reject });
      }),
    closed: () => false,
    taken: (id) => log.push(['taken', id]),
    report: (event) => log.push([event.type, event.commandId, event.text, event.data]),
    finish: (outcome, tokens) =>
      log.push(['finish', 'error' in outcome ? 'error' : outcome.result, tokens]),
    protocolFailure: (error) => log.push(['protocolFailure', (error as Error).message]),
  });
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  return { chain, replies, log, settled };
}

const usage = (input: number) => ({
  inputTokens: input,
  outputTokens: 1,
  totalTokens: input + 1,
});

test('the answered prompt hands the turn to the steer, and tokens add up', async () => {
  const { chain, replies, log, settled } = harness();
  chain.start([]);
  chain.steer('s1', []);
  replies[0]!.resolve({ stopReason: 'end_turn', usage: usage(10) });
  await settled();
  assert.deepEqual(log, [['taken', 's1']]);
  assert.equal(chain.active(), true);
  replies[1]!.resolve({ stopReason: 'end_turn', usage: usage(5) });
  await settled();
  assert.deepEqual(log.at(-1), [
    'finish',
    { stopReason: 'end_turn', usage: usage(5) },
    { inputTokens: 15, outputTokens: 2, totalTokens: 17 },
  ]);
  assert.equal(chain.active(), false);
});

test('a steer answered before the prompt it joined is taken and the turn stays open', async () => {
  const { chain, replies, log, settled } = harness();
  chain.start([]);
  chain.steer('s1', []);
  replies[1]!.resolve({ stopReason: 'end_turn', usage: usage(3) });
  await settled();
  assert.deepEqual(log, [['taken', 's1']]);
  replies[0]!.resolve({ stopReason: 'end_turn', usage: usage(4) });
  await settled();
  assert.deepEqual(log.at(-1)?.[2], { inputTokens: 7, outputTokens: 2, totalTokens: 9 });
});

test('an error from the handed-over prompt is reported, not dropped', async () => {
  const { chain, replies, log, settled } = harness();
  chain.start([]);
  chain.steer('s1', []);
  replies[0]!.reject(new Error('upstream failed'));
  await settled();
  assert.deepEqual(log, [
    ['error', undefined, 'upstream failed', undefined],
    ['taken', 's1'],
  ]);
});

test('a refused steer is reported and the running prompt still ends the turn', async () => {
  const { chain, replies, log, settled } = harness();
  chain.start([]);
  chain.steer('s1', []);
  replies[1]!.reject(new Error('busy'));
  await settled();
  assert.deepEqual(log, [
    [
      'error',
      's1',
      'The runner did not add the message to its turn: busy',
      { steerReplayMissing: true, steerRefused: true },
    ],
  ]);
  replies[0]!.resolve({ stopReason: 'end_turn' });
  await settled();
  assert.equal(log.at(-1)?.[0], 'finish');
});
