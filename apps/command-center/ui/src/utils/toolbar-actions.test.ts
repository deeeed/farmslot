import assert from 'node:assert/strict';
import { test } from 'node:test';

import { hiddenToolbarActions, withRevealedControls } from './toolbar-actions.js';
import { UI_DENSITY_PRESET_CONTROLS } from './ui-preferences-storage.js';

test('Minimal lists every hidden chat control plus Quick sidekick; Direct Access lists none', () => {
  const minimal = hiddenToolbarActions(UI_DENSITY_PRESET_CONTROLS.minimal, {
    chatOpen: true,
    copilotDrawerAvailable: true,
  });
  assert.deepEqual(
    minimal.map((action) => action.control),
    ['workspace', 'livePlan', 'skills', 'linkedWork', 'contextMeter', 'quickSidekick'],
  );
  assert.deepEqual(
    hiddenToolbarActions(UI_DENSITY_PRESET_CONTROLS.direct, {
      chatOpen: true,
      copilotDrawerAvailable: true,
    }),
    [],
  );
  const offChat = hiddenToolbarActions(UI_DENSITY_PRESET_CONTROLS.minimal, {
    chatOpen: false,
    copilotDrawerAvailable: false,
  });
  assert.deepEqual(offChat, []);
});

test('a reveal shows one control for this view without editing the preset', () => {
  const minimal = UI_DENSITY_PRESET_CONTROLS.minimal;
  const merged = withRevealedControls(minimal, new Set(['livePlan'] as const));
  assert.equal(merged.livePlan, true);
  assert.equal(merged.skills, false);
  assert.equal(minimal.livePlan, false);
});
