// ADR-080 A2: the input checks of the Task layer, tmux links and attention answers.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applySessionTmuxLinksUpdate,
  isSessionTmuxLink,
  nativeSessionTaskProgress,
  normalizeNativeSessionTaskAttach,
  normalizeSessionTmuxLinksTarget,
  normalizeWorkbenchAttentionResolve,
  sameWorkbenchAttentionAction,
  SESSION_TMUX_LINK_CAP,
  type SessionTmuxLink,
  sessionTmuxLinkKey,
  visibleSessionTmuxLinks,
  type WorkbenchAttentionAction,
} from '../src/index.js';

const SESSION = '11111111-2222-4333-8444-555555555555';
const AT = '2026-12-20T10:00:00.000Z';
const context = { nodes: { session: 'mini', gateway: 'macpro' }, at: AT };
const empty = { tmuxLinks: [], dismissedAutoLinks: [] };

test('an attached checklist starts unchecked and keeps its text', () => {
  const parsed = normalizeNativeSessionTaskAttach({
    sessionId: SESSION,
    source: 'inline',
    checklist: '# Plan\n- [x] One\n- [ ] Two [x]\n',
    acceptanceCriteria: [' Right ', 'Right'],
  });
  assert.ok(parsed.ok);
  assert.equal(parsed.value.checklist, '# Plan\n- [ ] One\n- [ ] Two [x]\n');
  assert.deepEqual(parsed.value.acceptanceCriteria, ['Right']);
  assert.equal(parsed.value.executionNodeId, 'local');

  for (const [params, error] of [
    [{ source: 'inline' }, /needs a checklist/],
    [{ source: 'inline', checklist: 'prose only' }, /at least one/],
    [{ source: 'skills/x', checklist: '- [ ] a' }, /only for an inline/],
    [{ source: 'inline', checklist: '- [ ] a', acceptanceCriteria: ['a\nb'] }, /one line/],
    [{ source: 'inline', checklist: '- [ ] a', publish: true }, /Unknown parameter publish/],
  ] as const) {
    const refused = normalizeNativeSessionTaskAttach({ sessionId: SESSION, ...params });
    assert.match(refused.ok ? '' : refused.error, error);
  }
});

test('progress counts only engine verdicts as proven', () => {
  const progress = nativeSessionTaskProgress({
    source: 'inline',
    attachedAt: AT,
    attachedGeneration: 'gen-1',
    steps: [
      { step: 1, text: 'a', checked: true },
      { step: 2, text: 'b', checked: false },
    ],
    criteria: [
      { id: 'ac-1', text: 'x', verdict: 'proven' },
      { id: 'ac-2', text: 'y', verdict: null },
    ],
    observedAt: AT,
  });
  assert.deepEqual(progress, {
    completedSteps: 1,
    totalSteps: 2,
    acProven: 1,
    acTotal: 2,
    observedAt: AT,
  });
});

test('tmux links: one entry per pane, a cap that refuses, and removals that stay removed', () => {
  const added = applySessionTmuxLinksUpdate(
    empty,
    {
      add: [
        { tmuxSession: 'metro', role: 'metro' },
        { tmuxSession: 'metro', role: 'dev-server', label: ' Web ' },
        { executionNodeId: 'local', tmuxSession: 'metro' },
      ],
    },
    context,
  );
  assert.ok(added.ok);
  assert.deepEqual(
    added.value.tmuxLinks.map((link) => [link.executionNodeId, link.role, link.label]),
    [
      ['mini', 'dev-server', 'Web'],
      ['macpro', 'other', undefined],
    ],
  );
  assert.ok(added.value.tmuxLinks.every(isSessionTmuxLink));

  const many = Array.from({ length: SESSION_TMUX_LINK_CAP + 1 }, (_, i) => ({
    tmuxSession: `s${i}`,
  }));
  const over = applySessionTmuxLinksUpdate(empty, { add: many }, context);
  assert.match(over.ok ? '' : over.error, /at most 8/);

  const auto: SessionTmuxLink = {
    executionNodeId: 'macpro',
    tmuxSession: 'slot-1',
    role: 'other',
    source: 'auto',
    attachedAt: AT,
  };
  assert.deepEqual(visibleSessionTmuxLinks(empty, [auto]), [auto]);
  const removed = applySessionTmuxLinksUpdate(
    empty,
    { remove: [{ executionNodeId: 'macpro', tmuxSession: 'slot-1' }] },
    { ...context, derivedAuto: [auto] },
  );
  assert.ok(removed.ok);
  assert.deepEqual(removed.value.dismissedAutoLinks, [sessionTmuxLinkKey(auto)]);
  assert.deepEqual(visibleSessionTmuxLinks(removed.value, [auto]), []);
});

test('a tmux link that could not be matched to a pane is refused', () => {
  for (const target of [
    { tmuxSession: 'a:b' },
    { tmuxSession: 'a', window: '@3' },
    { tmuxSession: 'a', pane: '1' },
    { tmuxSession: 'a', window: '1', pane: 'x' },
    { tmuxSession: 'a', command: 'rm' },
    { tmuxSession: 'a', executionNodeId: '../x' },
  ])
    assert.equal(
      applySessionTmuxLinksUpdate(empty, { add: [target] }, context).ok,
      false,
      JSON.stringify(target),
    );
  assert.equal(normalizeSessionTmuxLinksTarget({ sessionId: SESSION, force: true }).ok, false);
});

test('an attention answer names one whole action and carries one answer of its kind', () => {
  const request: WorkbenchAttentionAction = {
    kind: 'native-request',
    executionNodeId: 'local',
    sessionId: SESSION,
    generation: 'gen-1',
    requestId: 'req-1',
  };
  const key = `native:local/${SESSION}`;
  const ok = (params: Record<string, unknown>) => normalizeWorkbenchAttentionResolve(params).ok;
  assert.ok(ok({ key, action: request, decision: 'approve' }));
  assert.ok(ok({ key, action: request, answers: { q1: ['yes'] } }));
  assert.equal(ok({ key, action: request }), false);
  assert.equal(ok({ key, action: request, decision: 'approve', answers: {} }), false);
  assert.equal(ok({ key, action: request, decision: 'always' }), false);
  assert.equal(ok({ key, action: request, actionId: 'approve' }), false);
  const { generation: _generation, ...incomplete } = request;
  assert.equal(ok({ key, action: incomplete, decision: 'approve' }), false);
  const gate = { kind: 'run-gate', runId: 'r', gateId: 'd' };
  assert.ok(ok({ key: 'run:r', action: gate, actionId: 'go' }));
  assert.equal(ok({ key: 'run:r', action: gate, decision: 'approve' }), false);
  const quarantine = { kind: 'quarantine', claimId: 'device:x', handoffId: 'h', epoch: 3 };
  assert.ok(ok({ key: 'run:r', action: quarantine }));
  assert.equal(ok({ key: 'run:r', action: quarantine, actionId: 'go' }), false);

  assert.ok(sameWorkbenchAttentionAction(request, { ...request }));
  assert.equal(sameWorkbenchAttentionAction(request, { ...request, generation: 'gen-2' }), false);
  assert.equal(sameWorkbenchAttentionAction(request, undefined), false);
});
