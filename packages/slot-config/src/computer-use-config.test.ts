import assert from 'node:assert/strict';
import test from 'node:test';

import {
  normalizeRawRuntimeCapabilities,
  type RawProjectJson,
  validateRuntimeCapabilitiesConfig,
} from './config.js';

const ref = (action: 'start' | 'status' | 'stop', profile = 'app') => ({
  kind: 'node-tool' as const,
  tool: 'computer-use' as const,
  profile,
  action,
});
const claim = {
  id: 'computer-use',
  kind: 'device' as const,
  access: 'exclusive' as const,
  scope: 'machine' as const,
};
const provider = {
  label: 'Mac screen',
  version: '1',
  share_policy: 'exclusive' as const,
  cost: { class: 'medium' as const, resources: [claim] },
  actions: { acquire: ref('start'), health: ref('status'), release: ref('stop') },
  release_effects: ['Stops the driver.'],
};
const project = (change: object): RawProjectJson => ({
  computer_use: { app: {}, other: {} },
  runtime_capabilities: { providers: { 'mac-screen': { ...provider, ...change } } },
});
const validate = (change: object) => () =>
  validateRuntimeCapabilitiesConfig(project(change), 'project.json');

test('a computer-use provider holds the whole machine and stops at release', () => {
  assert.doesNotThrow(validate({}));
  assert.deepEqual(
    normalizeRawRuntimeCapabilities(project({}).runtime_capabilities)?.providers['mac-screen']
      ?.actions.acquire,
    ref('start'),
  );
  const { actions } = provider;
  for (const [change, message] of [
    [
      { actions: { ...actions, acquire: ref('start', 'missing') } },
      /must name a computer_use profile/,
    ],
    [{ actions: { ...actions, health: ref('status', 'other') } }, /one computer_use profile/],
    [{ actions: { ...actions, release: ref('status') } }, /release must be node-tool "stop"/],
    [{ cost: { class: 'medium', resources: [{ ...claim, scope: 'slot' }] } }, /machine scope/],
    [{ cost: { class: 'medium', resources: [] } }, /machine scope/],
    [{ share_policy: 'shared' }, /share_policy must be exclusive/],
    [
      {
        parameters: { type: 'object' },
        cost: { class: 'medium', resources: [{ ...claim, binding: 'recording-target' }] },
      },
      /no binding/,
    ],
    [{ keep_warm_ms: 1000 }, /keep_warm_ms must be absent or 0/],
  ] as const)
    assert.throws(validate(change), message);
});
