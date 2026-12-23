import assert from 'node:assert/strict';

import { act } from 'react';

/** Lets every promise already under way settle, and React with it. */
export const settle = () => act(async () => new Promise((resolve) => setImmediate(resolve)));

const WAIT_LIMIT_MS = 4_000;
/** Settles until `ready` holds, for what one turn may not finish, such as a `React.lazy` import. */
export async function waitFor(ready: () => boolean, label: string): Promise<void> {
  const deadline = performance.now() + WAIT_LIMIT_MS;
  while (!ready()) {
    assert.ok(performance.now() < deadline, `${label} within ${WAIT_LIMIT_MS} ms`);
    await settle();
  }
}
