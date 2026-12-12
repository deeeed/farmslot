import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import {
  type ConfigTemplateOptionsResult,
  Methods,
  type NativeSessionInfo,
  type RunCreateResult,
  type SlotClaimManualResult,
  type SlotStatus,
} from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

import type { UnifiedLauncherLaunchResult } from './unified-session-launcher-model.js';

const mockGateway = {
  request: async () => {
    throw new Error('Unexpected default gateway request in unit test');
  },
};
mock.module('../../gateway-client.js', { namedExports: { gateway: mockGateway } });
mock.module('../../configuration-resources.js', {
  namedExports: {
    readConfiguration: async () => ({ options: [] }),
  },
});

const { UnifiedSessionLauncher } = await import('./unified-session-launcher.js');

class TestUnifiedSessionLauncher extends UnifiedSessionLauncher {
  sync(): void {
    this.willUpdate();
  }
  setPromptValue(value: string): void {
    Reflect.set(this, 'prompt', value);
  }
  setNoteValue(value: string): void {
    Reflect.set(this, 'note', value);
  }
  setFlowInputValue(value: string): void {
    Reflect.set(this, 'flowInput', value);
  }
  setFlowNoteValue(value: string): void {
    Reflect.set(this, 'flowNote', value);
  }
  setTransportValue(value: 'native' | 'tmux'): void {
    Reflect.set(this, 'transport', value);
  }
  setSelectedFlowValue(value: string): void {
    Reflect.set(this, 'selectedFlow', value);
  }
}

function makeSlot(overrides: Partial<SlotStatus> = {}): SlotStatus {
  return {
    slot: 'runner-a-1',
    machine: 'runner-a',
    project: 'demo-project',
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

const SAMPLE_FLOW_OPTIONS: ConfigTemplateOptionsResult = {
  options: [
    { flowType: 'dev', fileName: 'dev.md', label: 'Dev', isDefault: true },
    { flowType: 'fix-bug', fileName: 'fix-bug.md', label: 'Fix Bug', isDefault: true },
    { flowType: 'review-pr', fileName: 'review-pr.md', label: 'Review PR', isDefault: true },
    { flowType: 'pr-complete', fileName: 'pr-complete.md', label: 'PR Complete', isDefault: true },
    { flowType: 'qa', fileName: 'qa.md', label: 'QA', isDefault: true },
  ],
};

test('slot mode defaults to Freeform Chat and dispatches SLOT_CLAIM_MANUAL with optional initial prompt', async () => {
  const requests: Array<{ method: string; params: unknown }> = [];
  const launched: UnifiedLauncherLaunchResult[] = [];
  const launcher = new TestUnifiedSessionLauncher();
  launcher.target = { kind: 'slot', slot: makeSlot() };
  launcher.gatewayClient = {
    async request<T>(method: string, params?: unknown): Promise<T> {
      requests.push({ method, params });
      if (method === Methods.SLOT_CLAIM_MANUAL) {
        return {
          slotId: 'runner-a-1',
          reservation: {
            sessionId: 'sess-manual-1',
            executionNodeId: 'runner-a',
            claimedAt: '2026-12-08T08:00:00.000Z',
          },
        } satisfies SlotClaimManualResult as T;
      }
      return {
        commandId: 'cmd-1',
        submitted: true,
        state: 'submitted',
        accepted: true,
      } as T;
    },
  };
  launcher.onLaunched = (result) => launched.push(result);
  launcher.sync();

  const rendered = litText(launcher.render()).replace(/\s+/g, ' ');
  assert.match(rendered, /unified-launcher-mode-tabs/);
  assert.match(rendered, /Freeform Chat/);
  assert.match(rendered, /Run Flow/);
  assert.match(rendered, /What would you like to work on\?/);

  launcher.setPromptValue('Investigate flaky integration test');
  launcher.setNoteValue('Manual investigation');
  const outcome = await launcher.submit();

  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.method, Methods.SLOT_CLAIM_MANUAL);
  assert.deepEqual(requests[0]?.params, {
    slotId: 'runner-a-1',
    runner: 'claude',
    model: 'claude-sonnet-4-6',
    effort: undefined,
    name: 'runner-a-1',
    note: 'Manual investigation',
    approvalMode: 'bypass',
  });
  assert.equal(requests[1]?.method, Methods.NATIVE_SESSION_SEND);
  assert.equal(
    (requests[1]?.params as { text?: string; sessionId?: string }).text,
    'Investigate flaky integration test',
  );
  assert.equal(
    (requests[1]?.params as { text?: string; sessionId?: string }).sessionId,
    'sess-manual-1',
  );
  assert.equal(outcome?.kind, 'slot-chat');
  assert.equal(launched.length, 1);
  assert.equal(launched[0]?.kind === 'slot-chat' && launched[0].promptSent, true);
});

test('slot mode Run Flow loads configured flows and dispatches RUN_CREATE_NATIVE or RUN_CREATE pinned to the slot', async () => {
  const loadedProjects: string[] = [];
  const requests: Array<{ method: string; params: unknown }> = [];
  const launched: UnifiedLauncherLaunchResult[] = [];
  const launcher = new TestUnifiedSessionLauncher();
  launcher.target = {
    kind: 'slot',
    slot: makeSlot({ slot: 'runner-a-2', project: 'demo-project' }),
  };
  launcher.loadFlows = async (project: string) => {
    loadedProjects.push(project);
    return SAMPLE_FLOW_OPTIONS;
  };
  launcher.gatewayClient = {
    async request<T>(method: string, params?: unknown): Promise<T> {
      requests.push({ method, params });
      return {
        run: { id: `run-${requests.length}` },
      } as RunCreateResult as T;
    },
  };
  launcher.onLaunched = (result) => launched.push(result);
  launcher.sync();

  launcher.setMode('flow');
  await launcher.refreshFlowsForProject('demo-project');

  assert.ok(loadedProjects.includes('demo-project'));
  const flowRendered = litText(launcher.render()).replace(/\s+/g, ' ');
  assert.match(flowRendered, /unified-launcher-flow-dev/);
  assert.match(flowRendered, /unified-launcher-flow-fix-bug/);
  assert.match(flowRendered, /unified-launcher-flow-review-pr/);
  assert.match(flowRendered, /unified-launcher-flow-pr-complete/);
  assert.match(flowRendered, /unified-launcher-flow-qa/);
  assert.match(flowRendered, /Pinned to <strong>runner-a-2<\/strong>/);

  launcher.setSelectedFlowValue('fix-bug');
  launcher.setFlowInputValue('DEMO-77');
  launcher.setFlowNoteValue('Check retry handling');
  launcher.setTransportValue('native');
  const nativeOutcome = await launcher.submit();

  assert.equal(requests[0]?.method, Methods.RUN_CREATE_NATIVE);
  assert.deepEqual(requests[0]?.params, {
    flowType: 'fix-bug',
    project: 'demo-project',
    slotId: 'runner-a-2',
    ticketOrPr: 'DEMO-77',
    transport: 'native',
    taskNote: 'Check retry handling',
    runner: 'claude',
    model: 'claude-sonnet-4-6',
  });
  assert.equal(nativeOutcome?.kind, 'run');

  launcher.setSelectedFlowValue('pr-complete');
  launcher.setFlowInputValue('#42');
  launcher.setTransportValue('tmux');
  const tmuxOutcome = await launcher.submit();

  assert.equal(requests[1]?.method, Methods.RUN_CREATE);
  assert.deepEqual(requests[1]?.params, {
    flowType: 'pr-complete',
    project: 'demo-project',
    slotId: 'runner-a-2',
    ticketOrPr: '#42',
    transport: 'tmux',
    runner: 'claude',
    model: 'claude-sonnet-4-6',
  });
  assert.equal(tmuxOutcome?.kind, 'run');
  assert.equal(launched.length, 2);
});

test('folder mode hides Run Flow tab, displays cwd clearly, and dispatches NATIVE_SESSION_CREATE', async () => {
  const requests: Array<{ method: string; params: unknown }> = [];
  const launcher = new TestUnifiedSessionLauncher();
  launcher.target = {
    kind: 'folder',
    executionNodeId: 'workstation-1',
    cwd: '/Users/dev/projects/scratch',
  };
  launcher.initialMode = 'flow';
  launcher.gatewayClient = {
    async request<T>(method: string, params?: unknown): Promise<T> {
      requests.push({ method, params });
      if (method === Methods.NATIVE_SESSION_CREATE) {
        return {
          session: {
            id: 'sess-folder-1',
            executionNodeId: 'workstation-1',
          } as NativeSessionInfo,
        } as T;
      }
      return {
        commandId: 'cmd-folder-1',
        submitted: true,
        state: 'submitted',
        accepted: true,
      } as T;
    },
  };
  launcher.sync();

  const rendered = litText(launcher.render()).replace(/\s+/g, ' ');
  assert.doesNotMatch(rendered, /unified-launcher-mode-tabs/);
  assert.doesNotMatch(rendered, /Run Flow/);
  assert.match(rendered, /unified-launcher-folder-cwd/);
  assert.match(rendered, /\/Users\/dev\/projects\/scratch/);
  assert.match(rendered, /workstation-1/);
  assert.match(rendered, /What would you like to work on\?/);

  launcher.setPromptValue('Summarize this directory');
  const outcome = await launcher.submit();
  assert.equal(requests[0]?.method, Methods.NATIVE_SESSION_CREATE);
  assert.equal(requests[1]?.method, Methods.NATIVE_SESSION_SEND);
  assert.equal(outcome?.kind, 'folder-chat');
});
