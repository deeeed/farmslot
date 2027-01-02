import assert from 'node:assert/strict';
import { test } from 'node:test';

import { assertReviewerLaunchable } from './trial-reviewer.js';

const config = { enabled: true, runner: 'codex', model: 'gpt-5.5', effort: 'high' };

test('a trial reviewer on another runner does not inherit the configured effort', () => {
  assert.doesNotThrow(() => assertReviewerLaunchable(config));
  assert.doesNotThrow(() =>
    assertReviewerLaunchable(config, {
      reviewRunner: 'antigravity',
      model: 'gemini-4-neon-high',
    }),
  );
});

test('a reviewer that cannot launch is refused as trial validation', () => {
  assert.throws(
    () => assertReviewerLaunchable({ ...config, effort: 'no-such-effort' }),
    /^Error: Invalid eval\.trial\.start params: .*effort/,
  );
  assert.throws(
    () => assertReviewerLaunchable({ ...config, model: 'opus' }),
    /^Error: Invalid eval\.trial\.start params: .*does not support model 'opus'/,
  );
  // A disabled project review never launches one.
  assert.doesNotThrow(() => assertReviewerLaunchable({ ...config, enabled: false, model: 'opus' }));
});
