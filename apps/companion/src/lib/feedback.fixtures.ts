import assert from 'node:assert/strict';

import { createConfirmApi, createConfirmController } from './confirm';
import { createToastApi, createToastController } from './toast';

/**
 * Real toast and confirmation controllers for hook tests, with timers that never fire, behind the
 * same API `lib/feedback` exports.
 */
export function testFeedback() {
  const toasts = createToastController({ schedule: () => 0, cancel: () => {} });
  const confirms = createConfirmController();
  return {
    toasts,
    confirms,
    /** Stands in for `lib/feedback`. */
    module: { ...createToastApi(toasts), ...createConfirmApi(confirms) },
    /** Picks the button labelled `text` on the open confirmation, then lets the next one show. */
    press(text: string) {
      const open = confirms.getSnapshot();
      assert(open, `no confirmation is open to press "${text}"`);
      const index = open.buttons.findIndex((button) => button.text === text);
      assert.notEqual(index, -1, `"${open.title}" has no "${text}" button`);
      confirms.choose(open.id, index);
      confirms.finish(open.id);
    },
  };
}
