import assert from 'node:assert/strict';
import { test } from 'node:test';

import { NodeLinkFailure } from '@farmslot/protocol';

import {
  authorizeNodeLinkGrantWithBackoff,
  isRetryableNodeLinkAuthorizeError,
} from './node-link-authorize-retry.js';

test('retries transient pre-admission CAPACITY/BACKPRESSURE until grant succeeds', async () => {
  const sleeps: number[] = [];
  let attempts = 0;
  await authorizeNodeLinkGrantWithBackoff(
    async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new NodeLinkFailure('CAPACITY', 'Node resource grant capacity reached.', {
          admitted: false,
        });
      }
      if (attempts === 2) {
        throw new NodeLinkFailure('BACKPRESSURE', 'Node overloaded.', { admitted: false });
      }
      return { granted: true };
    },
    () => ({ attempt: attempts + 1 }),
    {
      assertCurrent: async () => undefined,
      backoffMs: [10, 20, 40],
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
  );
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [10, 20]);
});

test('does not retry non-admitted=false or non-capacity errors and respects deadline/abort', async () => {
  assert.equal(
    isRetryableNodeLinkAuthorizeError(new NodeLinkFailure('CAPACITY', 'ambiguous')),
    false,
  );
  assert.equal(
    isRetryableNodeLinkAuthorizeError(
      new NodeLinkFailure('STALE_AUTHORITY', 'stale', { admitted: false }),
    ),
    false,
  );

  let staleCalls = 0;
  await assert.rejects(
    () =>
      authorizeNodeLinkGrantWithBackoff(
        async () => {
          staleCalls += 1;
          throw new NodeLinkFailure('STALE_AUTHORITY', 'stale', { admitted: false });
        },
        () => ({}),
        { assertCurrent: async () => undefined, backoffMs: [10, 20], sleep: async () => {} },
      ),
    (err: unknown) => err instanceof NodeLinkFailure && err.code === 'STALE_AUTHORITY',
  );
  assert.equal(staleCalls, 1);

  let exhaustedCalls = 0;
  await assert.rejects(
    () =>
      authorizeNodeLinkGrantWithBackoff(
        async () => {
          exhaustedCalls += 1;
          throw new NodeLinkFailure('CAPACITY', 'Node resource grant capacity reached.', {
            admitted: false,
          });
        },
        () => ({}),
        {
          deadlineMs: Date.now() + 5,
          assertCurrent: async () => undefined,
          backoffMs: [50, 100],
          sleep: async () => {},
        },
      ),
    (err: unknown) =>
      err instanceof NodeLinkFailure && err.code === 'CAPACITY' && err.details?.admitted === false,
  );
  assert.equal(exhaustedCalls, 1, 'must not sleep past command deadline');
});
