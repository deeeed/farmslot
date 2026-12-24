import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { isCurrentBundle } from './bundle-digest.js';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

test("the run's own bundle is the current one, before its output's", () => {
  const run = {
    artifactBundle: { bundleDigest: `sha256:${B}` },
    output: { artifactBundle: { bundleDigest: A } },
  };
  assert.equal(isCurrentBundle(run, A), false);
  assert.equal(isCurrentBundle(run, B), true);
  assert.equal(isCurrentBundle({ output: run.output }, A), true);
  assert.equal(isCurrentBundle({ output: run.output }, B), false);
});
