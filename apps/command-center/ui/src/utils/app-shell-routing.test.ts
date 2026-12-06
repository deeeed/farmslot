import assert from 'node:assert/strict';
import test from 'node:test';

import type { FeatureFlagsMap } from '@farmslot/protocol';

import { isDevCaptureHash, resolveShellHashState } from './app-shell-routing.js';

const ALL_ENABLED_FLAGS: FeatureFlagsMap = {
  copilot: true,
  copilotOverlay: true,
  devices: true,
  drops: true,
  alphaFeatures: true,
};

test('isDevCaptureHash recognizes dev capture/demo/focus flags only on dev routes', () => {
  assert.equal(isDevCaptureHash('dev?capture=1'), true);
  assert.equal(isDevCaptureHash('dev/slot?demo=1'), true);
  assert.equal(isDevCaptureHash('dev/run?focus=1'), true);
  assert.equal(isDevCaptureHash('dev/run?other=1'), false);
  assert.equal(isDevCaptureHash('fleet?capture=1'), false);
});

test('resolveShellHashState handles non-farm access levels and redirects empty native hashes', () => {
  const nativeEmpty = resolveShellHashState({
    currentHash: '',
    access: 'native',
    connection: 'connected',
    featureFlags: ALL_ENABLED_FLAGS,
    defaultRoute: 'fleet',
  });
  assert.equal(nativeEmpty.route, 'native');
  assert.equal(nativeEmpty.replaceHash, '#native');
  assert.equal(nativeEmpty.closeCommandPalette, true);
  assert.equal(nativeEmpty.closeCopilotOverlay, true);

  const noneAccess = resolveShellHashState({
    currentHash: '#decisions?gate=g-42',
    access: 'none',
    connection: 'disconnected',
    featureFlags: ALL_ENABLED_FLAGS,
    defaultRoute: 'fleet',
  });
  assert.equal(noneAccess.route, undefined);
  assert.equal(noneAccess.decisionGateParam, 'g-42');
  assert.equal(noneAccess.closeCommandPalette, true);
});

test('resolveShellHashState parses prefixed routes, aliases, and disabled feature bounces', () => {
  const compare = resolveShellHashState({
    currentHash: '#runs/compare?a=r1&b=r2',
    access: 'farm',
    connection: 'connected',
    featureFlags: ALL_ENABLED_FLAGS,
    defaultRoute: 'fleet',
  });
  assert.equal(compare.route, 'run-compare');
  assert.equal(compare.compareIdA, 'r1');
  assert.equal(compare.compareIdB, 'r2');

  const slotWorkspace = resolveShellHashState({
    currentHash: '#slot/mm1/workspace',
    access: 'farm',
    connection: 'connected',
    featureFlags: ALL_ENABLED_FLAGS,
    defaultRoute: 'fleet',
  });
  assert.equal(slotWorkspace.route, 'slot');
  assert.equal(slotWorkspace.slotParam, 'mm1');

  const violationsAlias = resolveShellHashState({
    currentHash: '#violations',
    access: 'farm',
    connection: 'connected',
    featureFlags: ALL_ENABLED_FLAGS,
    defaultRoute: 'fleet',
  });
  assert.equal(violationsAlias.route, 'intelligence');
  assert.equal(violationsAlias.replaceHash, '#intelligence');

  const disabledDevices = resolveShellHashState({
    currentHash: '#devices',
    access: 'farm',
    connection: 'connected',
    featureFlags: { ...ALL_ENABLED_FLAGS, devices: false },
    defaultRoute: 'fleet',
  });
  assert.equal(disabledDevices.route, 'fleet');
  assert.equal(disabledDevices.replaceHash, '#fleet');
});

test('resolveShellHashState bounces onboarding to fleet when already connected', () => {
  const connectedOnboarding = resolveShellHashState({
    currentHash: '#onboarding',
    access: 'farm',
    connection: 'connected',
    featureFlags: ALL_ENABLED_FLAGS,
    defaultRoute: 'fleet',
  });
  assert.equal(connectedOnboarding.route, 'fleet');
  assert.equal(connectedOnboarding.replaceHash, '#fleet');

  const disconnectedOnboarding = resolveShellHashState({
    currentHash: '#onboarding',
    access: 'farm',
    connection: 'disconnected',
    featureFlags: ALL_ENABLED_FLAGS,
    defaultRoute: 'onboarding',
  });
  assert.equal(disconnectedOnboarding.route, 'onboarding');
  assert.equal(disconnectedOnboarding.replaceHash, undefined);
});
