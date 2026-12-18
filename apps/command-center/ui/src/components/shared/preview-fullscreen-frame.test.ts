import assert from 'node:assert/strict';
import test from 'node:test';

import {
  nextWorkspaceExpanded,
  workspaceSidebarToggleTitle,
} from '../chat/native-workspace/workspace-chrome-controls.js';

import { shouldExitPreviewFullscreen } from './preview-fullscreen-frame.js';

test('Escape exits an open fullscreen preview only', () => {
  assert.equal(shouldExitPreviewFullscreen(true, 'Escape'), true);
  assert.equal(shouldExitPreviewFullscreen(false, 'Escape'), false);
  assert.equal(shouldExitPreviewFullscreen(true, 'Enter'), false);
});

test('workspace expand toggles and the file-list toggle names its action', () => {
  assert.equal(nextWorkspaceExpanded(false), true);
  assert.equal(nextWorkspaceExpanded(true), false);
  assert.equal(workspaceSidebarToggleTitle(true), 'Show file list');
  assert.match(workspaceSidebarToggleTitle(false), /^Hide file list/);
});
