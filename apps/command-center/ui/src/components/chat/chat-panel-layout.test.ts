import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { litBindings, litText } from '../../testing/lit-text.js';

mock.module('./copilot-ops-dock.js', { namedExports: {} });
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

test('secondary fallback target uses the shared review-dispatch-picker with saved runner/model/effort', () => {
  const panel = new ChatPanel();
  panel.open = true;
  Reflect.set(panel, 'settings', true);
  const query = Reflect.get(panel, 'runtimeQuery');
  query.onChange({
    status: 'ready',
    data: {
      session: {
        status: 'stopped',
        runner: 'pi',
        model: 'localsparks/DeepSeek-V4.1-Flash-1017-s1234',
        effort: 'medium',
        autostart: true,
        autostartSafetyTier: 'dangerous',
        unavailablePolicy: 'fallback',
        fallbacks: [{ runner: 'claude', model: 'sonnet', effort: 'high' }],
      },
    },
  });
  const fallbackPicker = Reflect.get(panel, 'fallbackPicker');
  assert.equal(fallbackPicker.selection.runner, 'claude');
  assert.equal(fallbackPicker.selection.model, 'sonnet');
  assert.equal(fallbackPicker.selection.effort, 'high');
  const runners = fallbackPicker.catalog.runners.map((entry: { id: string }) => entry.id);
  assert.ok(runners.includes('opencode'));
  assert.ok(runners.includes('grok'));
  const rendered = panel.render();
  assert.match(litText(rendered), /Secondary fallback target/);
  assert.equal(
    litBindings(rendered, '.viewModel=').includes(fallbackPicker),
    true,
    'fallback target should render through the shared review-dispatch-picker',
  );
});

test('the Co-Pilot panel wires cached runs and decisions into copilot-ops-dock', () => {
  const panel = new ChatPanel();
  panel.open = true;

  // Before both reads finish, the dock reports Checking… rather than All clear.
  const initialDock = litBindings(panel.render(), '.dockState=')[0] as {
    readState: string;
    summaryLabel: string;
  };
  assert.equal(initialDock.readState, 'loading');
  assert.equal(initialDock.summaryLabel, 'Checking…');

  const opsRuns = Reflect.get(panel, 'opsRunsQuery');
  const opsDecisions = Reflect.get(panel, 'opsDecisionsQuery');
  opsRuns.state = {
    status: 'ready',
    data: {
      runs: [
        {
          id: 'run-alpha-1234',
          familyId: 'fam-1',
          lane: 'production',
          flowType: 'fix-bug',
          status: 'monitoring',
          project: 'farmslot-farm',
          ticketOrPr: 'FS-77',
          slotId: 'macpro-1',
          branch: 'feat/dock',
          taskFile: null,
          steps: [{ name: 'worker-run', status: 'running' }],
          decisions: [],
          metrics: {},
          createdAt: '2026-12-01T00:00:00Z',
          updatedAt: '2026-12-01T01:00:00Z',
        },
      ],
    },
  };
  opsDecisions.state = {
    status: 'ready',
    data: {
      decisions: [
        {
          id: 'dec-alpha',
          type: 'plan_confirmation',
          slotId: 'macpro-1',
          title: 'Confirm rollout plan',
          description: 'Verify before starting.',
          context: {},
          actions: [{ id: 'approve', label: 'Approve', style: 'primary' }],
          createdAt: '2026-12-01T02:00:00Z',
        },
      ],
    },
  };
  const rendered = panel.render();
  const dockStates = litBindings(rendered, '.dockState=');
  assert.equal(dockStates.length, 1);
  const dock = dockStates[0] as {
    summaryLabel: string;
    pendingDecisions: Array<{ id: string }>;
    activeRuns: Array<{ id: string }>;
  };
  assert.equal(dock.summaryLabel, '1 decision · 1 active run');
  assert.equal(dock.pendingDecisions[0]?.id, 'dec-alpha');
  assert.equal(dock.activeRuns[0]?.id, 'run-alpha-1234');
});

test('chat-panel and chat components use sleek pickers with zero raw <select> elements and themed link contrast', () => {
  const panel = new ChatPanel();
  panel.open = true;
  Reflect.set(panel, 'settings', true);
  Reflect.set(panel, 'unavailablePolicy', 'fallback');
  const rendered = litText(panel.render());

  assert.doesNotMatch(
    rendered,
    /<select\b/i,
    'chat-panel must not render native <select> elements',
  );
  assert.match(rendered, /<sleek-select\b/i, 'chat-panel should render sleek-select pickers');
  assert.match(
    rendered,
    /chat-panel a,\s*chat-panel a:visited/,
    'chat-panel must style links and visited links for dark contrast',
  );

  const chatDir = dirname(fileURLToPath(import.meta.url));
  const sourceFiles = readdirSync(chatDir).filter(
    (name) => name.endsWith('.ts') && !name.endsWith('.test.ts'),
  );
  for (const file of sourceFiles) {
    const content = readFileSync(join(chatDir, file), 'utf8');
    assert.doesNotMatch(
      content,
      /<select(?:\s|>|$)/im,
      `${file} must not contain raw native <select> HTML elements`,
    );
  }
});

test('chat-panel overlay mode stays compact, hides redundant nav links, and forwards screenContextPrefix', () => {
  const panel = new ChatPanel();
  panel.open = true;
  panel.overlay = true;
  panel.screenContextPrefix = '[Current screen: Slot macpro-mm-4]';
  Reflect.set(panel, 'runtime', {
    status: 'running',
    runner: 'codex',
    model: 'gpt-6-astra',
    nativeSession: { sessionId: 'sess-1', executionNodeId: 'local' },
  });

  const rendered = panel.render();
  const text = litText(rendered);
  assert.doesNotMatch(text, /Launch an agent/);
  assert.doesNotMatch(text, /data-testid="copilot-target"/);
  assert.doesNotMatch(text, /data-testid="copilot-settings"/);
  assert.match(text, /chat-panel\[overlay\] \{\s*background: transparent;\s*\}/);
  assert.match(text, /chat-panel\[overlay\] native-session-view \{\s*min-height: 0;\s*\}/);

  // The live native-session-view is wrapped in Lit's keyed('copilot', template) directive.
  const renderedValues =
    typeof rendered === 'object' && rendered !== null && 'values' in rendered
      ? (rendered.values as readonly unknown[])
      : [];
  const keyedChild = renderedValues.find(
    (entry): entry is { values: readonly unknown[] } =>
      typeof entry === 'object' &&
      entry !== null &&
      'values' in entry &&
      Array.isArray(entry.values) &&
      entry.values[0] === 'copilot',
  );
  assert.ok(keyedChild, 'overlay chat-panel should render keyed copilot native-session-view');
  const nativeViewTemplate = keyedChild.values[1];
  assert.equal(
    litBindings(nativeViewTemplate, '.messageContextPrefix=').includes(
      '[Current screen: Slot macpro-mm-4]',
    ),
    true,
  );
  assert.equal(litBindings(nativeViewTemplate, '?compact=').includes(true), true);
});
