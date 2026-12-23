import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { KNOWN_RUNNERS } from './registry/definitions.js';

/** Makes `runner` native-only for one test: no shipped runner is, and the guard stays covered. */
export function makeNativeOnly(t: TestContext, runner: string): string {
  const definition = KNOWN_RUNNERS[runner];
  assert.ok(definition?.nativeTransport, `${runner} has a native transport`);
  KNOWN_RUNNERS[runner] = { ...definition, nativeOnly: true };
  t.after(() => {
    KNOWN_RUNNERS[runner] = definition;
  });
  return runner;
}
