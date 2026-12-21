import assert from 'node:assert/strict';
import { test } from 'node:test';

import { defaultFeatureFlags } from '@farmslot/protocol';

import { quickActionItems } from './quick-actions-model.js';

test('Quick Actions lead with Co-Pilot, then Dispatch / Decisions (badge) / Settings, then Devices', () => {
  const items = quickActionItems({
    featureFlags: { ...defaultFeatureFlags(), devices: true, alphaFeatures: false },
    needsYouCount: 3,
    copilotOverlayAvailable: true,
    copilotShortcut: '⌘J',
  });
  assert.deepEqual(
    items.map((item) => [item.id, item.tier, item.href ?? '']),
    [
      ['copilot', 'primary', ''],
      ['dispatch', 'primary', '#dispatch'],
      ['decisions', 'primary', '#decisions'],
      ['config', 'primary', '#settings'],
      ['devices', 'overflow', '#devices'],
      ['interface', 'overflow', '#config/interface'],
    ],
  );
  assert.equal(items.find((item) => item.id === 'decisions')?.badge, 3);
  assert.equal(items.find((item) => item.id === 'config')?.label, 'Settings');
  assert.equal(items[0]?.kbd, '⌘J');
});

test('Quick Actions drop Co-Pilot where the overlay cannot open and add alpha routes when enabled', () => {
  const items = quickActionItems({
    featureFlags: { ...defaultFeatureFlags(), devices: false, alphaFeatures: true },
    needsYouCount: 0,
    copilotOverlayAvailable: false,
  });
  const ids = items.map((item) => item.id);
  assert.equal(ids.includes('copilot'), false);
  assert.equal(ids.includes('devices'), false);
  assert.ok(['intelligence', 'analytics', 'evals', 'finetune'].every((id) => ids.includes(id)));
  assert.equal(items.find((item) => item.id === 'decisions')?.badge, undefined);
});

test('controls hidden by the density preset appear between primary and overflow items', () => {
  const items = quickActionItems({
    featureFlags: { ...defaultFeatureFlags(), devices: true, alphaFeatures: false },
    needsYouCount: 0,
    copilotOverlayAvailable: true,
    copilotLabel: 'lead',
    hiddenControls: [
      { control: 'livePlan', label: 'Show Live Plan' },
      { control: 'quickSidekick', label: 'Quick sidekick' },
    ],
  });
  assert.equal(items[0]?.label, 'lead');
  const tiers = items.map((item) => item.tier);
  assert.ok(tiers.lastIndexOf('primary') < tiers.indexOf('hidden-control'));
  assert.ok(tiers.lastIndexOf('hidden-control') < tiers.indexOf('overflow'));
  assert.deepEqual(
    items.filter((item) => item.reveal).map((item) => [item.id, item.reveal]),
    [
      ['reveal-livePlan', 'livePlan'],
      ['reveal-quickSidekick', 'quickSidekick'],
    ],
  );
});
