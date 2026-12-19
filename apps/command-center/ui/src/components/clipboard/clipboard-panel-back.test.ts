import assert from 'node:assert/strict';
import { test } from 'node:test';

import { litButtonClick, litText } from '../../testing/lit-text.js';
import { pageWindow } from '../../testing/page-globals.js';

import { ClipboardPanel } from './clipboard-panel.js';

test('#drops offers Back only when this page has an earlier view, and returns to it', () => {
  const panel = new ClipboardPanel();
  assert.doesNotMatch(litText(panel.render()), /data-testid="drops-back"/);

  let returned = 0;
  pageWindow.navigation = { canGoBack: true, back: () => returned++ };
  litButtonClick(panel.render(), 'drops-back')?.();
  assert.equal(returned, 1);
});
