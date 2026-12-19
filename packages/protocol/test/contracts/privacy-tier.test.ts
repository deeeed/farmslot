import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parsePrivacyTier,
  PRIVACY_TIERS,
  privacyTierAllows,
} from '../../src/contracts/privacy-tier.js';

test('the fallback matrix allows exactly the approved tier transitions', () => {
  const allowed = PRIVACY_TIERS.flatMap((source) =>
    PRIVACY_TIERS.filter((target) => privacyTierAllows(source, target)).map(
      (target) => `${source} -> ${target}`,
    ),
  );
  assert.deepEqual(allowed, [
    'personal -> personal',
    'personal -> local',
    'employer -> employer',
    'employer -> local',
    'local -> local',
  ]);
});

test('an unknown source or target is refused', () => {
  for (const tier of PRIVACY_TIERS) {
    assert.equal(privacyTierAllows(undefined, tier), false);
    assert.equal(privacyTierAllows(tier, undefined), false);
  }
  assert.equal(privacyTierAllows(undefined, undefined), false);
});

test('a tier is absent or one of the known values', () => {
  assert.equal(parsePrivacyTier(undefined), undefined);
  for (const tier of PRIVACY_TIERS) assert.equal(parsePrivacyTier(tier), tier);
  for (const value of [null, '', 'Personal', 'public', 1, ['local'], {}])
    assert.throws(
      () => parsePrivacyTier(value, 'project.json: privacy_tier'),
      /project\.json: privacy_tier must be one of: personal, employer, local/,
    );
});
