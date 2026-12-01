import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { litText } from '../../testing/lit-text.js';

mock.module('./native-session-view.js', { namedExports: {} });
mock.module('./chat-message.js', { namedExports: {} });
mock.module('../shared/review-dispatch-picker.js', { namedExports: {} });
mock.module('./native-session-observation.js', {
  namedExports: { observeNativeArchiveResource: () => () => undefined },
});
mock.module('../../gateway-client.js', {
  namedExports: {
    gateway: {
      connectionState: 'connected',
      authenticatedConnection: { capabilities: { conversationStreaming: 1 } },
    },
  },
});
mock.module('../../resource-cache.js', {
  namedExports: {
    getResourceCache: () => undefined,
    getResourceWorkspaceKey: () => 'scope',
    getResourceWorkspaceAccess: () => 'farm',
    subscribeResourceCache: () => () => undefined,
  },
});
mock.module('../../utils/url-state.js', {
  namedExports: {
    hashParams: () => new URLSearchParams('copilotTarget=copilot'),
    navigateHash: () => undefined,
    buildHash: () => '#copilot',
    hashRoute: () => 'copilot',
  },
});

const { ChatPanel } = await import('./chat-panel.js');

test('the Co-Pilot panel scrolls as a whole and keeps a usable conversation when controls crowd it', () => {
  const panel = new ChatPanel();
  panel.open = true;
  const text = litText(panel.render());
  const host = /chat-panel \{([^}]*)\}/.exec(text)?.[1] ?? '';
  assert.match(host, /min-height: 0;/);
  assert.match(host, /overflow-y: auto;/);
  assert.match(text, /chat-panel > :not\(native-session-view\) \{\s*flex: none;\s*\}/);
  assert.match(text, /chat-panel native-session-view \{\s*flex: 1 1 0;\s*min-height: 560px;\s*\}/);
});

test('the Co-Pilot panel renders always-on controls, preset button, and live fallback/skipped badges', () => {
  const panel = new ChatPanel();
  panel.open = true;
  Reflect.set(panel, 'settings', true);
  Reflect.set(panel, 'runtime', {
    status: 'running',
    runner: 'pi',
    model: 'localsparks/DeepSeek-V4.1-Flash-1017-s1234',
    effort: 'medium',
    autostart: true,
    autostartSafetyTier: 'dangerous',
    unavailablePolicy: 'fallback',
    activeFallback: { runner: 'codex', model: 'gpt-6-astra' },
  });
  Reflect.set(panel, 'unavailablePolicy', 'fallback');
  const runningText = litText(panel.render());
  assert.match(runningText, /Local Sparks · DeepSeek V4\.1 Flash/);
  assert.match(runningText, /Dangerous \(default\)/);
  assert.match(runningText, /Skip startup if offline/);
  assert.match(runningText, /Fall back to secondary/);
  assert.match(runningText, /Fallback: codex\/gpt-6-astra/);

  Reflect.set(panel, 'runtime', {
    status: 'stopped',
    providerStatus: {
      reachable: false,
      reason: 'localsparks endpoint unreachable',
      checkedAt: '2026-12-01T00:00:00Z',
    },
  });
  const skippedText = litText(panel.render());
  assert.match(skippedText, /Skipped · localsparks endpoint unreachable/);
});
