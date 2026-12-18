import assert from 'node:assert/strict';
import test from 'node:test';

import { workspaceSidebarToggleTitle } from '../chat/native-workspace/workspace-chrome-controls.js';

import {
  browserExitedPreviewFullscreen,
  shouldExitPreviewFullscreen,
} from './preview-fullscreen-frame.js';

test('Escape exits an open fullscreen preview only', () => {
  assert.equal(shouldExitPreviewFullscreen(true, 'Escape'), true);
  assert.equal(shouldExitPreviewFullscreen(false, 'Escape'), false);
  assert.equal(shouldExitPreviewFullscreen(true, 'Enter'), false);
});

test('leaving browser fullscreen closes the overlay only after the browser had granted it', () => {
  const element = { tagName: 'PREVIEW-FULLSCREEN-FRAME' };
  assert.equal(browserExitedPreviewFullscreen(true, true, null), true);
  assert.equal(browserExitedPreviewFullscreen(true, false, null), false, 'overlay-only fallback');
  assert.equal(browserExitedPreviewFullscreen(false, true, null), false);
  assert.equal(browserExitedPreviewFullscreen(true, true, element), false);
});

test('the file-list toggle names its action', () => {
  assert.equal(workspaceSidebarToggleTitle(true), 'Show file list');
  assert.match(workspaceSidebarToggleTitle(false), /^Hide file list/);
});
