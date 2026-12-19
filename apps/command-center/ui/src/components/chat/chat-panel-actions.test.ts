import assert from 'node:assert/strict';
import { test } from 'node:test';

import { litText } from '../../testing/lit-text.js';

import { type CopilotBarActionsInput, renderCopilotBarActions } from './chat-panel-actions.js';

const input = (overrides: Partial<CopilotBarActionsInput>): CopilotBarActionsInput => ({
  targetChoice: 'copilot',
  overlay: false,
  soulOpen: false,
  settings: false,
  nativeCopilotSupported: true,
  active: false,
  disabled: false,
  onOpenSoul() {},
  onToggleSettings() {},
  onNewSession() {},
  onStart() {},
  onStop() {},
  ...overrides,
});

test('#copilot bar offers the sidebar pin toggle without waiting for a runtime', () => {
  const pin = /<workspace-pin data-testid="copilot-sidebar-pin" copilot>/;
  // No runtime: the status read failed or is pending, and the toggle is still there.
  assert.match(litText(renderCopilotBarActions(input({}))), pin);
  assert.doesNotMatch(litText(renderCopilotBarActions(input({ overlay: true }))), pin);
  assert.doesNotMatch(litText(renderCopilotBarActions(input({ targetChoice: 'agent' }))), pin);
});
