import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  FleetNodeHealth,
  NativeCommandState,
  NativeSessionInfo,
  PendingDecision,
} from '@farmslot/protocol';

import {
  CONFIRM_AFTER_MS,
  createLeadMessageSender,
  decisionScreen,
  fleetPillLabel,
  leadCandidates,
  leadEnded,
  leadView,
  needsCallItems,
  nodeSkew,
  pinnedLead,
  roadmapRequestRoute,
  waitAgeLabel,
} from '../src/index.js';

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
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
    ...extra,
  };
}

const byId = (...sessions: NativeSessionInfo[]) =>
  new Map(sessions.map((session) => [session.id, session]));

test('a lead is one of the operator’s open chats, never a worker’s', () => {
  const sessions = byId(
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

test('the command bar says who a message reaches in each Lead Mode', () => {
  const lead = chat('a', { name: 'lead' });
  const pinned = pinnedLead(lead);
  assert.equal(leadView({ mode: 'copilot' }, new Map(), false).tag, 'Co-Pilot · $0 idle');
  assert.equal(leadView({ mode: 'copilot' }, new Map(), true).tag, 'Co-Pilot');
  assert.equal(leadView({ mode: 'off' }, new Map(), false).submit, 'New Chat');
  // The label saved with the pin stands in until the chat list has loaded.
  assert.equal(leadView(pinned, new Map(), false).tag, 'lead @ alpha');
  assert.equal(leadEnded(pinned, new Map()), false);
  const ended = byId({ ...lead, state: 'closed' });
  assert.equal(leadEnded(pinned, ended), true);
  assert.match(leadView(pinned, ended, false).route, /has ended/);
});

function sender(sent: NativeCommandState[], receipts: NativeCommandState[] = []) {
  const ids: string[] = [];
  const waits: number[] = [];
  let next = 0;
  const deliver = createLeadMessageSender(() => `command-${(next += 1)}`);
  const send = (target: typeof LEAD, text: string, farm = 'one') =>
    deliver(
      {
        farm,
        send: async (_target, commandId) => {
          ids.push(commandId);
          const state = sent.shift();
          if (!state) throw new Error('offline');
          return state;
        },
        receipts: async () => {
          const state = receipts.shift();
          return state ? [{ commandId: ids.at(-1) ?? '', state }] : [];
        },
        wait: async (ms) => void waits.push(ms),
      },
      target,
      text,
    );
  return { send, ids, waits };
}
const LEAD = { sessionId: 'a', executionNodeId: 'alpha' };

test('a send the runner has not confirmed is settled by the chat’s receipts', async () => {
  const { send, waits } = sender(['unknown'], ['unknown', 'accepted']);
  await send(LEAD, 'hello');
  assert.deepEqual(waits, CONFIRM_AFTER_MS.slice(0, 2));
});

test('an unconfirmed message keeps its command ID, so a retry cannot repeat it', async () => {
  const { send, ids, waits } = sender(['unknown', 'accepted', 'accepted']);
  await assert.rejects(send(LEAD, 'hello'), /has not confirmed your message yet/);
  assert.equal(waits.length, CONFIRM_AFTER_MS.length);
  await send(LEAD, 'hello');
  await send(LEAD, 'hello');
  assert.deepEqual(ids, ['command-1', 'command-1', 'command-2'], 'a confirmed one starts anew');
});

test('a failed request keeps its command ID; a refusal does not', async () => {
  const offline = sender([]);
  await assert.rejects(offline.send(LEAD, 'hello'), /offline\. Sending it again will not repeat/);
  await assert.rejects(offline.send(LEAD, 'hello'), /offline/);
  await assert.rejects(offline.send({ ...LEAD, sessionId: 'b' }, 'hello'), /offline/);
  assert.deepEqual(offline.ids, ['command-1', 'command-1', 'command-2']);

  await assert.rejects(offline.send(LEAD, 'hello', 'two'), /offline/);
  await assert.rejects(offline.send({ ...LEAD, sessionId: 'b' }, 'hello'), /offline/);
  assert.deepEqual(offline.ids.slice(3), ['command-3', 'command-2'], 'each farm keeps its own');

  const refused = sender(['failed', 'accepted']);
  await assert.rejects(refused.send(LEAD, 'hello'), /refused/);
  await refused.send(LEAD, 'hello');
  assert.deepEqual(refused.ids, ['command-1', 'command-2']);
});

const slot = {
  slot: 'a-1',
  project: 'wallet',
  machine: 'alpha',
  lifecycle: 'ready' as const,
  enabled: true,
  missingFromPool: false,
};

function node(machine: string, extra: Partial<FleetNodeHealth> = {}): FleetNodeHealth {
  return {
    machine,
    online: true,
    connected: true,
    draining: false,
    build: { behind: false, freshness: 'current' },
    captureHelper: { status: 'ok', version: '1' },
    cli: [],
    parity: [],
    severity: 'healthy',
    reasons: [],
    ...extra,
  };
}

test('the Fleet pill counts the slots that can take work, and names host skew first', () => {
  const slots = [
    slot,
    { ...slot, lifecycle: 'busy' as const },
    { ...slot, enabled: false },
    { ...slot, missingFromPool: true },
  ];
  assert.equal(fleetPillLabel(undefined, slots), 'Fleet · 1/2 ready');
  const old = node('beta', { build: { behind: true, freshness: 'behind' } });
  assert.equal(fleetPillLabel({ nodes: [node('alpha'), old] }, slots), 'Fleet · 2 nodes · 1 skew');
  // What a disconnected node last ran says nothing about it now.
  assert.deepEqual(nodeSkew({ ...old, connected: false }), []);
});

function decision(id: string, extra: Partial<PendingDecision> = {}): PendingDecision {
  return {
    id,
    type: 'engine_human_gate',
    slotId: 'a-1',
    title: id,
    description: '',
    context: {},
    actions: [{ id: 'approve', label: 'Approve', style: 'primary' }],
    createdAt: '2026-12-01T10:00:00Z',
    ...extra,
  };
}

test('what waits on a person comes longest wait first, without background work', () => {
  const items = needsCallItems({
    decisions: [
      decision('late', { createdAt: '2026-12-01T12:00:00Z' }),
      decision('learning', { type: 'improvement' }),
      decision('early'),
    ],
    waitingSessions: [
      chat('ask', { name: 'lead', pendingRequestSince: '2026-12-01T11:00:00Z' }),
      chat('unknown-age'),
    ],
    activeRuns: [],
    slots: [slot],
  });
  assert.deepEqual(
    items.map((item) => item.key),
    ['decision:early', 'session:alpha:ask', 'decision:late', 'session:alpha:unknown-age'],
  );
  assert.equal(items[0]?.place, 'wallet · alpha');
});

test('every decision names the screen that answers it, and none is answered in a list', () => {
  const runMeta = { runId: 'r1', familyId: 'f1', flowType: 'dev', ticketOrPr: 'X-1' } as const;
  const payload = (kind: string) => ({ kind }) as PendingDecision['payload'];
  const review = { screen: 'run', runId: 'r1', label: 'Open run to review' };
  for (const kind of ['review', 'ready', 'output-review', 'result-decision'])
    assert.deepEqual(decisionScreen(decision(kind, { runMeta, payload: payload(kind) })), review);
  const run = { screen: 'run', runId: 'r1', label: 'Open run' };
  for (const kind of ['slot_picker', 'collision', 'branch_affinity_nudge', 'review_continuation'])
    assert.deepEqual(decisionScreen(decision(kind, { runMeta, payload: payload(kind) })), run);
  assert.deepEqual(decisionScreen(decision('plain gate', { runMeta })), run);
  assert.deepEqual(decisionScreen(decision('retro', { runMeta, type: 'retrospective' })), {
    screen: 'family',
    familyId: 'f1',
    runId: 'r1',
    label: 'Open review',
  });
  const alone = { screen: 'decision', label: 'Open decision' };
  assert.deepEqual(decisionScreen(decision('no run')), alone);
  // The run's screen does not show what these propose.
  for (const type of ['improvement', 'engine_learnings_draft'] as const)
    assert.deepEqual(decisionScreen(decision(type, { runMeta, type })), alone);
  const route = '#roadmap?item=ri_1';
  assert.deepEqual(
    decisionScreen(decision('idea', { context: { kind: 'roadmap-promotion', route } })),
    { screen: 'roadmap', route, label: 'Open roadmap item' },
  );
});

test('a roadmap request leaves the list only when an action answers it', () => {
  const context = { kind: 'roadmap-promotion', route: '#roadmap?item=ri_1' };
  const idea = decision('idea', { context });
  assert.equal(roadmapRequestRoute(idea, 'review-promotion'), '#roadmap?item=ri_1&promote=1');
  assert.equal(roadmapRequestRoute(idea, 'open-roadmap'), '#roadmap?item=ri_1');
  assert.equal(roadmapRequestRoute(idea, 'revise-runner'), '#roadmap?item=ri_1&runnerPicker=1');
  assert.equal(roadmapRequestRoute(idea, 'dismiss'), undefined);
  // Even without its route, opening the roadmap never answers the request.
  const lost = decision('lost', { context: { kind: 'roadmap-promotion' } });
  assert.equal(roadmapRequestRoute(lost, 'review-promotion'), '#roadmap?promote=1');
  assert.equal(roadmapRequestRoute(decision('other'), 'open-roadmap'), undefined);
  // The payload alone names a request too, and its own promotion route wins.
  const payload = { ...context, promotionRoute: '#roadmap?item=ri_1&promote=1&from=payload' };
  const byPayload = { ...decision('payload'), payload: payload as never };
  assert.equal(roadmapRequestRoute(byPayload, 'review-promotion'), payload.promotionRoute);
  assert.equal(roadmapRequestRoute(byPayload, 'open-roadmap'), context.route);
  assert.equal(decisionScreen(byPayload).screen, 'roadmap');
});

test('a wait reads as minutes, hours, then days', () => {
  const at = (minutes: number) => waitAgeLabel(0, minutes * 60_000);
  assert.deepEqual(
    [at(0), at(4), at(130), at(120), at(26 * 60), at(48 * 60), waitAgeLabel(undefined, 1)],
    ['<1m', '4m', '2h 10m', '2h', '1d 2h', '2d', ''],
  );
});
