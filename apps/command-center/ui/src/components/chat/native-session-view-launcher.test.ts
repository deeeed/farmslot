import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { NativeSessionCatalogResult, SlotStatus } from '@farmslot/protocol';
import { ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import { litText } from '../../testing/lit-text.js';

import type { NativeSessionViewState } from './native-session-view/native-session-view-state.js';

mock.module('../../gateway-client.js', { namedExports: { gateway: {} } });
mock.module('../../state.js', {
  namedExports: {
    getState: () => ({
      globalFilters: { projects: [], machines: [] },
      fleet: { slots: [] },
    }),
  },
});

const { chooseCustomLaunch, chooseLaunch } =
  await import('./native-session-view/native-session-view-launch-effects.js');
const { renderNewSessionView } =
  await import('./native-session-view/native-session-view-launch-renderers.js');

function makeSlot(overrides: Partial<SlotStatus> = {}): SlotStatus {
  return {
    slot: 'node-a-1',
    machine: 'node-a',
    project: 'demo-app',
    branch: 'main',
    enabled: true,
    lifecycle: 'ready',
    phase: null,
    currentRunId: '',
    agent: 'idle',
    runner: 'claude',
    model: 'claude-sonnet-4-6',
    health: { ssh: 'LOCAL', device: '-', devserver: '-', cdp: '-', fixtures: 'OK' },
    ...overrides,
  } as SlotStatus;
}

function makeCatalog(): NativeSessionCatalogResult {
  return {
    runners: [
      {
        runner: 'claude',
        defaultModel: 'claude-sonnet-4-6',
        models: ['claude-sonnet-4-6'],
        modes: ['default', 'plan'],
      },
    ],
    executionNodes: [
      {
        executionNodeId: 'local',
        label: 'local',
        homeDirectory: '/Users/dev',
      },
    ],
    contexts: [
      {
        label: 'node-a-1',
        cwd: '/repos/demo-1',
        executionNodeId: 'local',
        project: 'demo-app',
        slotId: 'node-a-1',
        supportsProfiles: false,
      },
      {
        label: 'notes',
        cwd: '/Users/dev/notes',
        executionNodeId: 'local',
        supportsProfiles: false,
      },
    ],
  };
}

function makeHost(overrides: Partial<NativeSessionViewState> = {}): NativeSessionViewState {
  const host = {
    catalog: makeCatalog(),
    fleetSlotsOverride: [makeSlot()],
    sessions: [],
    unavailableNodes: [],
    executionNodeId: 'local',
    cwd: '/repos/demo-1',
    customCwd: false,
    launchMode: 'chat' as const,
    prompt: '',
    sessionName: '',
    observableWork: false,
    mode: 'default' as const,
    approvalMode: 'ask' as const,
    busy: false,
    connected: true,
    catalogCurrent: true,
    fixedTarget: false,
    worker: undefined,
    dragOver: false,
    profileReady: true,
    error: '',
    executionPicker: new ReviewDispatchViewModel({ context: { allowedActions: ['chat'] } }),
    newSessionAttachments: [],
    voiceDictation: { state: 'idle', target: null, transcript: '', error: '' },
    voiceSttCapability: undefined,
    voiceClips: [],
    key: (suffix: string) => suffix,
    syncLaunchUrl: () => undefined,
    renderApprovalMode: () => '',
    requestUpdate: () => undefined,
    create: async () => undefined,
    submitPrompt: async () => undefined,
    ...overrides,
  };
  return host as unknown as NativeSessionViewState;
}

test('native new-session launcher shows Freeform Chat | Run Flow switcher when selected workspace resolves to a farm slot', () => {
  const host = makeHost();
  const chatRendered = litText(renderNewSessionView(host)).replace(/\s+/g, ' ');
  assert.match(chatRendered, /unified-launcher-mode-tabs/);
  assert.match(chatRendered, /Freeform Chat/);
  assert.match(chatRendered, /Run Flow/);
  assert.match(chatRendered, /node-a-1 · demo-app/);
  assert.match(chatRendered, /native-prompt/);

  host.launchMode = 'flow';
  const flowRendered = litText(renderNewSessionView(host)).replace(/\s+/g, ' ');
  assert.match(flowRendered, /native-flow-launcher/);
  assert.match(flowRendered, /unified-session-launcher/);
  assert.match(flowRendered, /native-workspace-picker/);
  assert.doesNotMatch(flowRendered, /native-prompt/);
});

test('native new-session launcher hides Run Flow when workspace is a non-slot folder, custom dir, or fixedTarget', () => {
  const host = makeHost({ launchMode: 'flow' });
  chooseLaunch(host, JSON.stringify(['local', '/Users/dev/notes']));
  assert.equal(host.launchMode, 'chat');
  const folderRendered = litText(renderNewSessionView(host)).replace(/\s+/g, ' ');
  assert.doesNotMatch(folderRendered, /unified-launcher-mode-tabs/);
  assert.doesNotMatch(folderRendered, /Run Flow/);
  assert.match(folderRendered, /native-prompt/);

  host.launchMode = 'flow';
  chooseCustomLaunch(host, 'local', '/Users/dev/scratch');
  assert.equal(host.launchMode, 'chat');
  const customRendered = litText(renderNewSessionView(host)).replace(/\s+/g, ' ');
  assert.doesNotMatch(customRendered, /unified-launcher-mode-tabs/);
  assert.doesNotMatch(customRendered, /Run Flow/);

  const copilotHost = makeHost({ fixedTarget: true });
  const copilotRendered = litText(renderNewSessionView(copilotHost)).replace(/\s+/g, ' ');
  assert.doesNotMatch(copilotRendered, /unified-launcher-mode-tabs/);
  assert.doesNotMatch(copilotRendered, /Run Flow/);
});

test('New Chat offers Observable Work off by default, and not for the Co-Pilot', () => {
  const host = makeHost();
  assert.match(litText(renderNewSessionView(host)), /native-observable-work/);
  assert.equal(host.observableWork, false);
  assert.doesNotMatch(
    litText(renderNewSessionView(makeHost({ fixedTarget: true }))),
    /native-observable-work/,
  );
});
