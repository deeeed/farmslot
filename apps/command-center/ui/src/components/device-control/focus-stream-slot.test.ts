import assert from 'node:assert/strict';
import test from 'node:test';

import { FocusStreamController } from './focus-stream-slot.js';

function panel() {
  let updates = 0;
  const controller = new FocusStreamController({
    addController() {},
    removeController() {},
    requestUpdate: () => void updates++,
    updateComplete: Promise.resolve(true),
  });
  controller.hostConnected();
  return { controller, updates: () => updates };
}

test('one focus stream per tab: the newest wins and the older one gets it back', () => {
  const docked = panel();
  const floating = panel();
  docked.controller.want(true);
  assert.equal(docked.controller.granted, true);
  floating.controller.want(true);
  assert.deepEqual([docked.controller.granted, floating.controller.granted], [false, true]);
  assert.equal(docked.updates(), 2);
  floating.controller.hostDisconnected();
  assert.equal(docked.controller.granted, true);
  docked.controller.want(false);
  assert.equal(docked.controller.granted, false);
});
