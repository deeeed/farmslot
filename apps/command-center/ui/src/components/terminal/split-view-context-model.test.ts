import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentContext } from '@farmslot/protocol';

import { resolveSplitViewContextSelection } from './split-view-context-model.js';

function makeNativeContext(overrides: Partial<AgentContext> = {}): AgentContext {
  return {
    id: 'fix-bug',
    role: 'fix-bug',
    label: 'Bugfix',
    status: 'working',
    runId: 'run-1',
    slotId: 'macpro-mme-4',
    runner: 'pi',
    model: 'localsparks/DeepSeek-V4.1-Flash-1017-s1234',
    nativeSession: {
      sessionId: 'sess-1',
      leaseId: 'lease-1',
      commandId: 'cmd-1',
      ownerPrincipalId: 'farm-automation',
      executionNodeId: 'local',
      generation: 'gen-1',
    },
    ...overrides,
  };
}

function makeTmuxContext(overrides: Partial<AgentContext> = {}): AgentContext {
  return {
    id: 'fix-bug-tmux',
    role: 'fix-bug',
    label: 'Bugfix',
    status: 'working',
    runId: 'run-1',
    slotId: 'macpro-mme-4',
    runner: 'claude',
    ...overrides,
  };
}

test('defaults to live native worker tab when no explicit context is selected', () => {
  const ctx = makeNativeContext();
  const res = resolveSplitViewContextSelection({
    contexts: [ctx],
    slotId: 'macpro-mme-4',
    selectedContextId: undefined,
  });

  assert.equal(res.tabs.length, 1);
  assert.equal(res.nativeWorker?.contextId, 'fix-bug');
  assert.equal(res.contextId, '');
  assert.equal(res.role, '');
  assert.equal(res.bareSession, false);
});

test('prefers actively working native worker over idle/history native tabs', () => {
  const history = makeNativeContext({
    id: 'rev-1',
    role: 'review',
    status: 'complete',
    nativeSession: {
      sessionId: 'sess-rev-1',
      leaseId: 'lease-rev-1',
      commandId: 'cmd-rev-1',
      ownerPrincipalId: 'farm-automation',
      executionNodeId: 'local',
      generation: 'gen-rev-1',
      releasedAt: '2026-12-06T10:00:00Z',
    },
  });
  const active = makeNativeContext({ id: 'fix-bug', status: 'working' });
  const res = resolveSplitViewContextSelection({
    contexts: [history, active],
    slotId: 'macpro-mme-4',
    selectedContextId: undefined,
  });

  assert.equal(res.nativeWorker?.contextId, 'fix-bug');
});

test('does not hide an actively working tmux worker behind an idle live native lease in mixed runs', () => {
  const tmuxWorking = makeTmuxContext({ id: 'fix-bug', status: 'working' });
  const warmNativeReviewer = makeNativeContext({
    id: 'rev-1',
    role: 'review',
    status: 'idle',
  });
  const res = resolveSplitViewContextSelection({
    contexts: [tmuxWorking, warmNativeReviewer],
    slotId: 'macpro-mme-4',
    selectedContextId: undefined,
  });

  assert.equal(res.tabs.length, 1);
  assert.equal(res.nativeWorker, undefined);
  assert.equal(res.bareSession, false);
});

test('honors explicit bare-tmux selection even when a live native worker exists', () => {
  const ctx = makeNativeContext();
  const res = resolveSplitViewContextSelection({
    contexts: [ctx],
    slotId: 'macpro-mme-4',
    selectedContextId: '',
  });

  assert.equal(res.nativeWorker, undefined);
  assert.equal(res.bareSession, true);
  assert.equal(res.contextId, '');
});

test('honors explicit hash contextId for tmux or specific native tab', () => {
  const nativeCtx = makeNativeContext({ id: 'fix-bug' });
  const tmuxCtx = makeTmuxContext({ id: 'rev-tmux', role: 'review' });

  const tmuxPick = resolveSplitViewContextSelection({
    contexts: [nativeCtx, tmuxCtx],
    slotId: 'macpro-mme-4',
    selectedContextId: undefined,
    hashContextId: 'rev-tmux',
  });
  assert.equal(tmuxPick.nativeWorker, undefined);
  assert.equal(tmuxPick.contextId, 'rev-tmux');
  assert.equal(tmuxPick.role, 'review');

  const nativePick = resolveSplitViewContextSelection({
    contexts: [nativeCtx, tmuxCtx],
    slotId: 'macpro-mme-4',
    selectedContextId: undefined,
    hashContextId: 'fix-bug',
  });
  assert.equal(nativePick.nativeWorker?.contextId, 'fix-bug');
  assert.equal(nativePick.contextId, '');
});

test('keeps tmux default for tmux-only runs with no native tabs', () => {
  const tmuxCtx = makeTmuxContext();
  const res = resolveSplitViewContextSelection({
    contexts: [tmuxCtx],
    slotId: 'macpro-mme-4',
    selectedContextId: undefined,
  });

  assert.equal(res.tabs.length, 0);
  assert.equal(res.nativeWorker, undefined);
  assert.equal(res.bareSession, false);
});

test('falls back to read-only native tab even when another slot has a tmux context or subtask shares nativeSessionOwner', () => {
  const history = makeNativeContext({
    id: 'fix-bug',
    status: 'complete',
    nativeSession: {
      sessionId: 'sess-1',
      leaseId: 'lease-1',
      commandId: 'cmd-1',
      ownerPrincipalId: 'farm-automation',
      executionNodeId: 'local',
      generation: 'gen-1',
      releasedAt: '2026-12-06T10:00:00Z',
    },
  });
  const sharedSubtask: AgentContext = {
    id: 'subtask-1',
    role: 'subtask',
    label: 'Subtask',
    status: 'complete',
    runId: 'run-1',
    slotId: 'macpro-mme-4',
    runner: 'pi',
    nativeSessionOwner: { contextId: 'fix-bug', sessionId: 'sess-1', leaseId: 'lease-1' },
  };
  const otherSlotTmux = makeTmuxContext({ id: 'other-tmux', slotId: 'macpro-mme-5' });
  const res = resolveSplitViewContextSelection({
    contexts: [history, sharedSubtask, otherSlotTmux],
    slotId: 'macpro-mme-4',
    selectedContextId: undefined,
  });

  assert.equal(res.nativeWorker?.contextId, 'fix-bug');
});

test('falls back to fleet slot contexts strictly matching runId when run list has not hydrated', () => {
  const matchingSlotCtx = makeNativeContext({ id: 'fix-bug', runId: 'run-new' });
  const staleSlotCtx = makeNativeContext({ id: 'old-bug', runId: 'run-old' });
  const unownedSlotCtx = makeNativeContext({ id: 'no-run', runId: '' });
  const { slotId: _s1, ...summaryMatch } = matchingSlotCtx;
  const { slotId: _s2, ...summaryStale } = staleSlotCtx;
  const { slotId: _s3, runId: _r3, ...summaryUnowned } = unownedSlotCtx;

  const res = resolveSplitViewContextSelection({
    contexts: [],
    slots: [
      {
        slot: 'macpro-mme-4',
        agentContexts: [summaryStale, summaryUnowned, summaryMatch],
      },
    ],
    runId: 'run-new',
    slotId: 'macpro-mme-4',
    selectedContextId: undefined,
  });

  assert.equal(res.tabs.length, 1);
  assert.equal(res.nativeWorker?.contextId, 'fix-bug');
});
