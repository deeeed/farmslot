import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { CopilotRuntimeSession } from '@farmslot/protocol';

import {
  liveSidekicks,
  nextSidekickName,
  quickSidekickCreateParams,
  sidekickTargetKey,
} from './copilot-sidekick-model.js';

type Primary = Parameters<typeof quickSidekickCreateParams>[0];

function primary(overrides: Partial<Primary> = {}): Primary {
  const checkout: CopilotRuntimeSession['checkout'] = {
    path: '/Users/op/dev/farmslot',
    branch: 'main',
    head: 'abc123',
    dirtyFileCount: 0,
    dirtyPaths: [],
  };
  return {
    runner: 'claude',
    model: 'opus',
    effort: 'high',
    displayName: 'lead',
    nativeSession: { sessionId: 'lead-session', executionNodeId: 'mac-1' },
    checkout,
    ...overrides,
  };
}

test('quick sidekick inherits runner, model, effort, checkout and node under a distinct name', () => {
  const params = quickSidekickCreateParams(primary(), []);
  assert.deepEqual(params, {
    executionNodeId: 'mac-1',
    runner: 'claude',
    cwd: '/Users/op/dev/farmslot',
    model: 'opus',
    effort: 'high',
    name: 'Sidekick',
  });
  // A plain standalone chat: nothing that binds it to the primary runtime or its memory.
  const keys = Object.keys(params);
  for (const forbidden of ['runtimeId', 'resumeSessionId', 'hierarchy', 'env', 'workLinks']) {
    assert.equal(keys.includes(forbidden), false, forbidden);
  }
  assert.notEqual(params.name, 'lead');
});

test('sidekick names never reuse the primary display name or an existing sidekick', () => {
  assert.equal(nextSidekickName('lead', []), 'Sidekick');
  assert.equal(nextSidekickName('lead', ['Sidekick']), 'Sidekick 2');
  assert.equal(nextSidekickName('lead', ['Sidekick', 'sidekick 2']), 'Sidekick 3');
  assert.equal(nextSidekickName('Sidekick', []), 'Quick sidekick');
  assert.equal(nextSidekickName('Co-Pilot', []), 'Sidekick');
  const fromPrimaryNamedSidekick = quickSidekickCreateParams(
    primary({ displayName: 'Sidekick' }),
    [],
  );
  assert.equal(fromPrimaryNamedSidekick.name, 'Quick sidekick');
});

test('quick sidekick refuses to start without an inheritable primary', () => {
  assert.throws(() => quickSidekickCreateParams(primary({ runner: '' }), []), /no runner/);
  const blank = primary();
  assert.throws(
    () => quickSidekickCreateParams({ ...blank, checkout: { ...blank.checkout, path: ' ' } }, []),
    /checkout/,
  );
  const localOnly = quickSidekickCreateParams(primary({ nativeSession: undefined, model: '' }), []);
  assert.equal(localOnly.executionNodeId, 'local');
  assert.equal('model' in localOnly, false);
});

test('closed or failed sidekicks leave the switcher; unknown (just created) ones stay', () => {
  const refs = [
    { sessionId: 'a', executionNodeId: 'local', name: 'Sidekick' },
    { sessionId: 'b', executionNodeId: 'local', name: 'Sidekick 2' },
    { sessionId: 'c', executionNodeId: 'mac-1', name: 'Sidekick 3' },
  ];
  const sessions = new Map([
    ['local:a', { state: 'idle' }],
    ['local:b', { state: 'closed' }],
  ]);
  assert.deepEqual(
    liveSidekicks(refs, sessions).map((ref) => ref.sessionId),
    ['a', 'c'],
  );
  assert.equal(sidekickTargetKey(refs[2]!), 'sidekick:mac-1:c');
});
