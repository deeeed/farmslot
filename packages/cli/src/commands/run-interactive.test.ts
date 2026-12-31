import assert from 'node:assert/strict';
import test from 'node:test';

import { interactiveRunConflict, interactiveRunDefaults } from '@farmslot/protocol';

import { assertRunTarget } from './chat-run.js';
import {
  buildCloseParams,
  buildReviewParams,
  type InteractiveCreateOptions,
  withInteractiveFlow,
} from './run-interactive.js';

const flowOf = (opts: InteractiveCreateOptions) => withInteractiveFlow(opts).flowType;

test('--interactive names each flag it conflicts with', () => {
  for (const [params, flag] of [
    [{ mode: 'autonomous' }, '--mode autonomous'],
    [{ mode: 'validation' }, '--mode validation'],
    [{ flowType: 'fix-bug' }, '--flow-type fix-bug'],
    [{ transport: 'tmux' }, '--transport tmux'],
    [{ completionPolicy: 'artifact-only' }, 'artifact-only'],
  ] as const)
    assert.match(interactiveRunConflict(params) ?? '', new RegExp(`conflicts with .*${flag}`));
  assert.equal(
    interactiveRunConflict({ flowType: 'dev', mode: 'interactive', transport: 'native' }),
    null,
  );
});

test('--interactive fills in the dev flow, the git-only profile and the native transport', () => {
  assert.equal(flowOf({ interactive: true }), 'dev');
  assert.equal(flowOf({ interactive: true, flowType: 'qa' }), 'qa');
  assert.equal(flowOf({}), undefined);
  assert.deepEqual(interactiveRunDefaults({}), {
    flowType: 'dev',
    mode: 'interactive',
    devInteractiveProfile: 'lightweight',
    transport: 'native',
    prepareProfile: 'interactive',
  });
  assert.equal(interactiveRunDefaults({ prepareProfile: 'core' }).prepareProfile, 'core');
});

test('review and close refuse contradictory flags', () => {
  assert.throws(() => buildReviewParams('r', { model: 'm' }), /need --runner/);
  assert.deepEqual(buildReviewParams('r', { runner: 'codex', effort: 'high' }), {
    runId: 'r',
    reviewer: { runner: 'codex', effort: 'high' },
  });
  assert.throws(() => buildCloseParams('r', { keep: true, discard: true }), /not both/);
  assert.deepEqual(buildCloseParams('r', { pr: '12', keep: true }), {
    runId: 'r',
    prRef: '12',
    unsavedWork: 'keep',
  });
  assert.deepEqual(buildCloseParams('r', {}), { runId: 'r' });
});

test('--run replaces every other way to name a session', () => {
  assert.doesNotThrow(() => assertRunTarget(undefined, { run: 'r' }));
  assert.doesNotThrow(() => assertRunTarget('lead', {}));
  assert.throws(() => assertRunTarget(undefined, {}), /Name the session/);
  assert.throws(() => assertRunTarget('lead', { run: 'r' }), /a target/);
  assert.throws(() => assertRunTarget(undefined, { run: 'r', node: 'n' }), /--node/);
  assert.throws(() => assertRunTarget(undefined, { run: 'r', parent: true }), /--parent/);
});
