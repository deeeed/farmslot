import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type ConfigTemplateOptionsResult, Methods, type SlotStatus } from '@farmslot/protocol';

import {
  buildFolderSessionCreateParams,
  buildSlotClaimManualParams,
  buildSlotFlowRunRequest,
  canSubmitUnifiedLauncher,
  createLauncherExecutionPicker,
  extractConfiguredFlows,
  resolveEffectiveLauncherMode,
  resolveSelectedFlowType,
  resolveSlotForLaunchChoice,
  supportsFlowMode,
  unifiedLauncherTargetKey,
} from './unified-session-launcher-model.js';

function makeSlot(overrides: Partial<SlotStatus> = {}): SlotStatus {
  return {
    slot: 'node-a-1',
    machine: 'node-a',
    project: 'acme-app',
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

test('supportsFlowMode and resolveEffectiveLauncherMode enable Run Flow only for slot targets', () => {
  const slotTarget = { kind: 'slot' as const, slot: makeSlot() };
  const folderTarget = { kind: 'folder' as const, executionNodeId: 'local', cwd: '/tmp/workspace' };

  assert.equal(supportsFlowMode(slotTarget), true);
  assert.equal(supportsFlowMode(folderTarget), false);
  assert.equal(supportsFlowMode(undefined), false);

  assert.equal(resolveEffectiveLauncherMode(slotTarget, 'flow'), 'flow');
  assert.equal(resolveEffectiveLauncherMode(slotTarget, 'chat'), 'chat');
  assert.equal(resolveEffectiveLauncherMode(folderTarget, 'flow'), 'chat');
  assert.equal(resolveEffectiveLauncherMode(undefined, 'flow'), 'chat');

  assert.equal(unifiedLauncherTargetKey(slotTarget), 'slot:node-a-1:acme-app');
  assert.equal(unifiedLauncherTargetKey(folderTarget), 'folder:local:/tmp/workspace');
});

test('extractConfiguredFlows collects and orders worker and execution template flows without shadowed duplicates', () => {
  const result: ConfigTemplateOptionsResult = {
    options: [
      {
        flowType: 'qa',
        fileName: 'qa.md',
        label: 'QA default',
        isDefault: true,
      },
      {
        flowType: 'fix-bug',
        fileName: 'fix-bug.md',
        label: 'Fix bug default',
        isDefault: true,
      },
      {
        flowType: 'dev',
        fileName: 'dev.md',
        label: 'Dev default',
        isDefault: true,
      },
    ],
    executionTemplates: {
      configured: true,
      availableDomains: [],
      unavailableSources: [],
      filteredSources: [],
      options: [
        {
          id: 'review-pr-standard',
          sourceId: 'project',
          flow: 'review-pr',
          title: 'PR Review',
          platforms: [],
          labels: [],
          relativePath: 'templates/review-pr.md',
          sha256: 'abc',
          sourceKind: 'project',
        },
        {
          id: 'pr-complete-shadowed',
          sourceId: 'fallback',
          flow: 'pr-complete',
          title: 'Shadowed PR Complete',
          platforms: [],
          labels: [],
          relativePath: 'templates/pr-complete.md',
          sha256: 'def',
          sourceKind: 'fallback',
          shadowedBy: 'project',
        },
      ],
    },
  };

  const flows = extractConfiguredFlows(result);
  assert.deepEqual(
    flows.map((flow) => flow.flowType),
    ['dev', 'fix-bug', 'review-pr', 'qa'],
  );
  assert.equal(flows[0]?.defaultTemplateLabel, 'Dev default');
  assert.equal(flows[2]?.defaultTemplateLabel, 'PR Review');

  assert.equal(resolveSelectedFlowType(flows, ''), 'dev');
  assert.equal(resolveSelectedFlowType(flows, 'qa'), 'qa');
  assert.equal(resolveSelectedFlowType(flows, 'update-branch'), 'dev');
  assert.equal(resolveSelectedFlowType(flows.slice(1), ''), 'fix-bug');
  assert.equal(resolveSelectedFlowType([], 'dev'), '');
});

test('createLauncherExecutionPicker initializes known slot defaults and falls back for unknown runners', () => {
  const knownPicker = createLauncherExecutionPicker({
    kind: 'slot',
    slot: makeSlot({ runner: 'claude', model: 'claude-sonnet-4-6' }),
  });
  assert.equal(knownPicker.toSelection().runner, 'claude');

  const unknownPicker = createLauncherExecutionPicker({
    kind: 'slot',
    slot: makeSlot({ runner: 'scripted', model: 'scripted-v1' }),
  });
  assert.ok(unknownPicker.toSelection().runner);
  assert.notEqual(unknownPicker.toSelection().runner, 'scripted');
});

test('buildSlotClaimManualParams and buildFolderSessionCreateParams trim fields cleanly', () => {
  const claimParams = buildSlotClaimManualParams({
    slot: makeSlot({ slot: 'node-a-2' }),
    runner: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    sessionName: '  debugging-session  ',
    note: '  investigating flake  ',
    approvalMode: 'bypass',
  });
  assert.deepEqual(claimParams, {
    slotId: 'node-a-2',
    runner: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    name: 'debugging-session',
    note: 'investigating flake',
    approvalMode: 'bypass',
  });

  const folderParams = buildFolderSessionCreateParams({
    executionNodeId: 'node-b',
    cwd: '  /repos/demo  ',
    runner: 'claude',
    model: 'claude-sonnet-4-6',
    sessionName: '  folder-chat  ',
    approvalMode: 'ask',
  });
  assert.deepEqual(folderParams, {
    executionNodeId: 'node-b',
    cwd: '/repos/demo',
    runner: 'claude',
    model: 'claude-sonnet-4-6',
    effort: undefined,
    mode: 'default',
    approvalMode: 'ask',
    name: 'folder-chat',
  });
});

test('buildSlotFlowRunRequest picks RUN_CREATE_NATIVE vs RUN_CREATE and pins slotId', () => {
  const slot = makeSlot({ slot: 'node-a-3', project: 'acme-app' });

  const nativeDev = buildSlotFlowRunRequest({
    slot,
    flowType: 'dev',
    ticketOrPr: '  Add unified launcher  ',
    taskNote: '  Keep tests green  ',
    transport: 'native',
    runner: 'claude',
    model: 'claude-sonnet-4-6',
    effort: 'medium',
  });
  assert.equal(nativeDev.method, Methods.RUN_CREATE_NATIVE);
  assert.deepEqual(nativeDev.params, {
    flowType: 'dev',
    project: 'acme-app',
    slotId: 'node-a-3',
    ticketOrPr: 'Add unified launcher',
    transport: 'native',
    mode: 'interactive',
    initialContext: 'Add unified launcher',
    taskNote: 'Keep tests green',
    runner: 'claude',
    model: 'claude-sonnet-4-6',
    effort: 'medium',
  });

  const tmuxFix = buildSlotFlowRunRequest({
    slot,
    flowType: 'fix-bug',
    ticketOrPr: 'ACME-42',
    transport: 'tmux',
    runner: 'codex',
  });
  assert.equal(tmuxFix.method, Methods.RUN_CREATE);
  assert.deepEqual(tmuxFix.params, {
    flowType: 'fix-bug',
    project: 'acme-app',
    slotId: 'node-a-3',
    ticketOrPr: 'ACME-42',
    transport: 'tmux',
    runner: 'codex',
  });
});

test('canSubmitUnifiedLauncher enforces mode-specific readiness rules', () => {
  const slotTarget = { kind: 'slot' as const, slot: makeSlot() };
  const folderTarget = { kind: 'folder' as const, executionNodeId: 'local', cwd: '/repos/demo' };

  assert.equal(
    canSubmitUnifiedLauncher({
      target: slotTarget,
      mode: 'chat',
      busy: false,
      prompt: '',
      flowType: '',
      flowInput: '',
      runner: 'claude',
    }),
    true,
  );
  assert.equal(
    canSubmitUnifiedLauncher({
      target: folderTarget,
      mode: 'chat',
      busy: false,
      prompt: '   ',
      flowType: '',
      flowInput: '',
      runner: 'claude',
    }),
    false,
  );
  assert.equal(
    canSubmitUnifiedLauncher({
      target: folderTarget,
      mode: 'chat',
      busy: false,
      prompt: 'Inspect build errors',
      flowType: '',
      flowInput: '',
      runner: 'claude',
    }),
    true,
  );
  assert.equal(
    canSubmitUnifiedLauncher({
      target: slotTarget,
      mode: 'flow',
      busy: false,
      prompt: '',
      flowType: 'fix-bug',
      flowInput: '',
      runner: 'claude',
    }),
    false,
  );
  assert.equal(
    canSubmitUnifiedLauncher({
      target: slotTarget,
      mode: 'flow',
      busy: false,
      prompt: '',
      flowType: 'fix-bug',
      flowInput: 'ACME-101',
      runner: 'claude',
      flowsLoading: false,
    }),
    true,
  );
});

test('resolveSlotForLaunchChoice resolves matching fleet slots and ignores non-slot folders', () => {
  const slot = makeSlot({ slot: 'node-a-1', project: 'acme-app' });
  assert.equal(
    resolveSlotForLaunchChoice(
      {
        kind: 'workspace',
        slotId: 'node-a-1',
        project: 'acme-app',
        executionNodeId: 'node-a',
        cwd: '/repos/acme-1',
      },
      [slot],
    ),
    slot,
  );

  const fallback = resolveSlotForLaunchChoice(
    {
      kind: 'workspace',
      slotId: 'node-a-9',
      project: 'acme-app',
      executionNodeId: 'node-a',
      cwd: '/repos/acme-9',
    },
    [slot],
  );
  assert.equal(fallback?.slot, 'node-a-9');
  assert.equal(fallback?.project, 'acme-app');

  assert.equal(
    resolveSlotForLaunchChoice(
      {
        kind: 'workspace',
        slotId: null,
        project: null,
        executionNodeId: 'local',
        cwd: '/Users/dev/notes',
      },
      [slot],
    ),
    undefined,
  );
  assert.equal(
    resolveSlotForLaunchChoice(
      {
        kind: 'custom',
        slotId: null,
        project: null,
        executionNodeId: 'local',
        cwd: '/Users/dev/custom',
      },
      [slot],
    ),
    undefined,
  );
});
