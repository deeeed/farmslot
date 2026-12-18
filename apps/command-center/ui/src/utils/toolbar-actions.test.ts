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

test('a reveal reaches only the chat view that accepts it (the main #native chat)', async () => {
  const { requestToolbarReveal, ToolbarRevealController } = await import('./toolbar-actions.js');
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  try {
    const host = () => ({
      addController() {},
      removeController() {},
      requestUpdate() {},
      updateComplete: Promise.resolve(true),
    });
    const opened: string[] = [];
    const main = new ToolbarRevealController(
      host(),
      (c) => opened.push(`main:${c}`),
      () => true,
    );
    const drawer = new ToolbarRevealController(
      host(),
      (c) => opened.push(`drawer:${c}`),
      () => false,
    );
    main.hostConnected();
    drawer.hostConnected();
    requestToolbarReveal('workspace');
    assert.deepEqual(opened, ['main:workspace']);
    assert.deepEqual([...drawer.revealed], []);
    main.hostDisconnected();
    drawer.hostDisconnected();
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
