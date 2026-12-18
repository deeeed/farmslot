import assert from 'node:assert/strict';
import test from 'node:test';

import { workspaceSidebarToggleTitle } from '../chat/native-workspace/workspace-chrome-controls.js';

import {
  shouldExitPreviewFullscreen,
  shouldReclaimPreviewFocus,
} from './preview-fullscreen-frame.js';

test('Escape exits an open fullscreen preview only', () => {
  assert.equal(shouldExitPreviewFullscreen(true, 'Escape'), true);
  assert.equal(shouldExitPreviewFullscreen(false, 'Escape'), false);
  assert.equal(shouldExitPreviewFullscreen(true, 'Enter'), false);
});

test('an open fullscreen preview reclaims focus from its sandboxed iframe only', () => {
  const tag = (tagName: string) => ({ tagName });
  assert.equal(shouldReclaimPreviewFocus(true, tag('IFRAME')), true);
  assert.equal(shouldReclaimPreviewFocus(false, tag('IFRAME')), false);
  assert.equal(shouldReclaimPreviewFocus(true, tag('BUTTON')), false);
  assert.equal(shouldReclaimPreviewFocus(true, null), false);
});

test('the file-list toggle names its action', () => {
  assert.equal(workspaceSidebarToggleTitle(true), 'Show file list');
  assert.match(workspaceSidebarToggleTitle(false), /^Hide file list/);
});
