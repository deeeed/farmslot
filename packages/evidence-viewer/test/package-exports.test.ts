import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const packageRoot = fileURLToPath(new URL('..', import.meta.url));

// A node process without the test runner's loader is a real consumer of the build.
test('the built package loads and exports both pages and the publisher', () => {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const result = spawnSync(
    process.execPath,
    [
      '-e',
      `const viewer = require('@farmslot/evidence-viewer');
      for (const name of ['renderEvidenceReviewPage', 'renderRunEvidencePage', 'publishEvidence', 'createEvidencePublisher'])
        if (typeof viewer[name] !== 'function') throw new Error(name + ' is not exported');`,
    ],
    { cwd: packageRoot, env, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
});
