import assert from 'node:assert/strict';
import test from 'node:test';

import {
  firstRunDestination,
  ONBOARDING_SLIDES,
  setupHidesQuickActions,
  slideIndexForOffset,
} from './onboarding-model';

const fresh = {
  access: 'none',
  profileCount: 0,
  onboardingSeen: false,
  storeScreenshotMode: false,
} as const;

test('a fresh install opens the intro, and later launches the connection guide', () => {
  assert.equal(firstRunDestination(fresh), '/onboarding');
  assert.equal(firstRunDestination({ ...fresh, onboardingSeen: true }), '/connection');
});

test('an unread answer waits instead of flashing the intro', () => {
  assert.equal(firstRunDestination({ ...fresh, onboardingSeen: null }), 'pending');
});

test('a saved gateway, any access and store screenshots never see the first run', () => {
  for (const onboardingSeen of [null, false, true]) {
    assert.equal(firstRunDestination({ ...fresh, onboardingSeen, profileCount: 1 }), null);
    assert.equal(
      firstRunDestination({ ...fresh, onboardingSeen, storeScreenshotMode: true }),
      null,
    );
    for (const access of ['farm', 'native', 'member'] as const)
      assert.equal(firstRunDestination({ ...fresh, onboardingSeen, access }), null);
  }
});

test('a scroll offset resolves to a valid slide', () => {
  const last = ONBOARDING_SLIDES.length - 1;
  assert.equal(slideIndexForOffset(0, 0), 0);
  assert.equal(slideIndexForOffset(-40, 390), 0);
  assert.equal(slideIndexForOffset(200, 390), 1);
  assert.equal(slideIndexForOffset(390 * 9, 390), last);
});

test('quick actions stay off the intro, and off the connection screen until access', () => {
  for (const route of ['/onboarding', '/setup-guide', '/preview'])
    assert.equal(setupHidesQuickActions(route, 'farm'), true);
  assert.equal(setupHidesQuickActions('/connection', 'none'), true);
  assert.equal(setupHidesQuickActions('/connection', 'farm'), false);
  assert.equal(setupHidesQuickActions('/home', 'farm'), false);
});
