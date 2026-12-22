import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  NativeSessionCapabilities,
  NativeSessionInfo,
  NativeSessionObservableWork,
} from '@farmslot/protocol';

import { activeWorkRows, sessionRowKey } from './active-work-model.js';
import { fleetPillLabel } from './fleet-popover-model.js';
import { leadCandidates, leadEnded, leadView, pinnedLead } from './lead-mode-model.js';

const CAPS: NativeSessionCapabilities = {
  modes: ['default'],
  streaming: true,
  tools: true,
  approvals: true,
  questions: true,
  interrupt: true,
  resume: true,
};

function chat(id: string, extra: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id,
    generation: 'gen-1',
    hostPid: 100,
    runner: 'scripted',
    nativeSessionId: `native-${id}`,
    ownerPrincipalId: 'owner-a',
    executionNodeId: 'alpha',
    accountContextId: 'native-local:owner-a',
    cwd: '/workspace/app',
    executable: 'scripted',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    capabilities: CAPS,
    ...extra,
  };
}

const byKey = (...sessions: NativeSessionInfo[]) =>
  new Map(sessions.map((session) => [sessionRowKey(session), session]));

function unit(state: NativeSessionObservableWork['state'], updatedAt = 1) {
  return { id: `unit-${updatedAt}`, title: 'Unit', state, verifiedPass: false, updatedAt };
}

test('a lead is one of the operator’s open chats, never a worker’s', () => {
  const sessions = byKey(
    chat('b', { name: 'zeta' }),
    chat('a', { name: 'lead' }),
    chat('w', { workerManaged: true }),
    chat('x', { state: 'closed' }),
  );
  assert.deepEqual(
    leadCandidates(sessions).map((session) => session.name),
    ['lead', 'zeta'],
  );
});

test('the Command Bar says who a message reaches in each Lead Mode', () => {
  const lead = chat('a', { name: 'lead' });
  const pinned = pinnedLead(lead);
  assert.equal(leadView({ mode: 'copilot' }, new Map(), false).tag, 'Co-Pilot · $0 idle');
  assert.equal(leadView({ mode: 'copilot' }, new Map(), true).tag, 'Co-Pilot');
  assert.equal(leadView({ mode: 'off' }, new Map(), false).submit, 'New Chat');
  // The label saved with the pin stands in until the chat list has loaded.
  assert.equal(leadView(pinned, new Map(), false).tag, 'lead @ alpha');
  assert.equal(leadEnded(pinned, new Map()), false);
  const ended = byKey({ ...lead, state: 'closed' });
  assert.equal(leadEnded(pinned, ended), true);
  assert.match(leadView(pinned, ended, false).route, /has ended/);
});

test('active work lists open units first, then running turns, and leaves finished ones out', () => {
  const rows = activeWorkRows({
    sessions: byKey(
      chat('turn', { state: 'running' }),
      chat('old', { observableWork: unit('running', 1) }),
      chat('new', { observableWork: unit('blocked', 2) }),
      chat('done', { observableWork: unit('done', 3) }),
      chat('idle'),
      chat('beta', { state: 'running', executionNodeId: 'beta' }),
    ),
    runs: [],
    slots: [],
    filters: { projects: [], machines: ['alpha'] },
  });
  assert.deepEqual(
    rows.map((row) => [row.kind, row.key]),
    [
      ['work', 'native:alpha/new'],
      ['work', 'native:alpha/old'],
      ['session', 'native:alpha/turn'],
    ],
  );
});

test('the Fleet pill counts the slots that can take work', () => {
  const slot = {
    machine: 'alpha',
    lifecycle: 'ready' as const,
    enabled: true,
    missingFromPool: false,
  };
  assert.equal(
    fleetPillLabel(undefined, [
      slot,
      { ...slot, lifecycle: 'busy' },
      { ...slot, enabled: false },
      { ...slot, missingFromPool: true },
    ]),
    'Fleet · 1/2 ready',
  );
});
