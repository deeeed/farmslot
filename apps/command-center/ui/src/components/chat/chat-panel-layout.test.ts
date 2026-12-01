import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { litBindings, litText } from '../../testing/lit-text.js';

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
    autostart: true,
    unavailablePolicy: 'skip',
    terminalReason: 'provider-unavailable: localsparks endpoint unreachable',
    providerStatus: {
      reachable: false,
      reason: 'localsparks endpoint unreachable',
      checkedAt: '2026-12-01T00:00:00Z',
    },
  });
  const skippedText = litText(panel.render());
  assert.match(skippedText, /Skipped · localsparks endpoint unreachable/);
});

test('fallback runner select binds ?selected on the saved non-first runner option on first mount', () => {
  const panel = new ChatPanel();
  panel.open = true;
  Reflect.set(panel, 'settings', true);
  Reflect.set(panel, 'unavailablePolicy', 'fallback');
  Reflect.set(panel, 'fallbackRunner', 'pi');
  const rendered = panel.render();
  const picker = Reflect.get(panel, 'picker');
  const runners = picker.catalog.runners.map((entry: { id: string }) => entry.id);
  const piIndex = runners.indexOf('pi');
  assert.ok(piIndex > 0, 'pi should not be the first catalog runner');
  // 2 safety-tier options + 2 unavailable-policy options precede the fallback-runner options.
  const fallbackSelected = litBindings(rendered, '?selected=').slice(4);
  assert.equal(fallbackSelected.length, runners.length);
  assert.equal(fallbackSelected[piIndex], true);
  assert.equal(fallbackSelected[0], false);
  assert.ok(runners.includes('opencode'));
  assert.ok(runners.includes('grok'));
});
