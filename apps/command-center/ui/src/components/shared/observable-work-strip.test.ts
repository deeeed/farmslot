import assert from 'node:assert/strict';
import test from 'node:test';

import { nothing } from 'lit';

import type { NativeSessionInfo, NativeSessionObservableWork } from '@farmslot/protocol';

import { litBinding, litText } from '../../testing/lit-text.js';
import { renderNativeSessionHeader } from '../chat/native-session-header.js';
import { renderNativeSessionSwitcher } from '../chat/native-session-switcher.js';

import { ObservableWorkChecklist } from './observable-work-checklist.js';
import { ObservableWorkStrip, renderObservableWork } from './observable-work-strip.js';

const work: NativeSessionObservableWork = {
  id: 'c'.repeat(32),
  title: 'Ship it',
  state: 'running',
  done: 3,
  total: 7,
  currentStep: 'Write tests',
  verifiedPass: false,
  updatedAt: 1_797_900_000_000,
};
const session: NativeSessionInfo = {
  id: '11111111-1111-4111-8111-111111111111',
  generation: 'gen-1',
  hostPid: 1,
  runner: 'claude',
  nativeSessionId: 'conversation',
  ownerPrincipalId: 'owner',
  executionNodeId: 'node-a',
  accountContextId: 'ambient',
  cwd: '/dev/app',
  executable: 'claude',
  version: '1',
  mode: 'default',
  accountMode: 'native',
  state: 'running',
  capabilities: {
    modes: ['default'],
    streaming: true,
    tools: true,
    approvals: true,
    questions: true,
    interrupt: true,
    resume: true,
  },
};

function strip(value: Partial<NativeSessionObservableWork>): string {
  const element = new ObservableWorkStrip();
  element.work = { ...work, ...value };
  return litText(element.render()).replace(/\s+/g, ' ');
}

test('the strip shows counts, the current step, the state and a bar of the same share', () => {
  const text = strip({});
  assert.match(text, /3\/7/);
  assert.match(text, /Write tests/);
  assert.match(text, /Running/);
  assert.match(text, /role="?progressbar/);
  assert.match(text, /width:43%/);
  assert.doesNotMatch(text, /Needs decision|Verified/);
  // Without a plan there is no share to draw.
  assert.doesNotMatch(
    strip({ done: undefined, total: undefined, currentStep: undefined }),
    /progressbar/,
  );
});

test('an open question and a verified pass each get their badge, and done alone gets none', () => {
  assert.match(
    strip({ state: 'blocked', ask: { text: 'Keep rows?' } }),
    /Needs decision<|work-decision/,
  );
  assert.doesNotMatch(strip({ state: 'blocked' }), /work-decision/);
  assert.doesNotMatch(strip({ state: 'done', done: 7 }), /work-verified/);
  assert.match(strip({ state: 'done', done: 7, verifiedPass: true }), /work-verified/);
});

test('a chat without a unit renders nothing at all', () => {
  assert.equal(renderObservableWork(undefined), nothing);
  assert.equal(new ObservableWorkStrip().render(), nothing);
});

test('the open chat lists each named step with its status, and only strips a unit without them', () => {
  const checklist = new ObservableWorkChecklist();
  checklist.work = work;
  assert.match(litText(checklist.render()), /observable-work-strip/);
  assert.doesNotMatch(litText(checklist.render()), /work-steps/);
  checklist.work = {
    ...work,
    total: 3,
    done: 1,
    steps: [
      { id: 'a', title: 'Plan', status: 'done' },
      { id: 'b', title: 'Write tests', status: 'in_progress' },
      { id: 'c', title: 'Ship', status: 'pending' },
    ],
  };
  const text = litText(checklist.render()).replace(/\s+/g, ' ');
  assert.match(text, /work-steps-toggle/);
  assert.match(text, /✓.*Plan.*Done.*●.*Write tests.*In progress.*○.*Ship.*Pending/);
  assert.equal(new ObservableWorkChecklist().render(), nothing);
});

const headerContext = {
  selectedId: session.id,
  selectedNodeId: 'node-a',
  session,
  connected: true,
  caughtUp: true,
  busy: false,
  workspace: false,
  workspaceAllowed: false,
  taskHistory: false,
  fullscreen: false,
  requestCount: 0,
  toggleFullscreen() {},
  refresh() {},
  toggleWorkspace() {},
};

test('the session header has the strip only for a unit, and never for a run worker', () => {
  const shown = renderNativeSessionHeader({ ...headerContext, observableWork: work });
  assert.match(litText(shown), /observable-work-checklist/);
  assert.equal(litBinding(shown, '.work='), work);
  assert.doesNotMatch(litText(renderNativeSessionHeader(headerContext)), /observable-work/);
  const worker = {
    runId: 'run',
    contextId: 'context',
    label: 'Worker',
    readOnly: false,
    binding: {
      sessionId: session.id,
      executionNodeId: session.executionNodeId,
      ownerPrincipalId: session.ownerPrincipalId,
      leaseId: 'lease',
      commandId: 'command',
    },
  };
  assert.doesNotMatch(
    litText(renderNativeSessionHeader({ ...headerContext, observableWork: work, worker })),
    /observable-work/,
  );
});

test('the switcher option names the unit, draws its share and flags what needs the operator', () => {
  const option = (observableWork?: NativeSessionObservableWork, state = session.state) =>
    litText(
      renderNativeSessionSwitcher({
        switcher: { sessions: [{ ...session, state, observableWork }], select() {} },
        selectedId: '',
        selectedNodeId: '',
        hasSession: false,
        busy: false,
      }),
    );
  assert.match(option(work), /3\/7 · Write tests — \/dev\/app/);
  assert.match(option(work), /data-progress=43/);
  assert.match(option(work), /data-extra-badges=default:Running/);
  // A proof can stay valid while a new question is open: both show, next to the chat's own state.
  const both = option({ ...work, state: 'blocked', ask: { text: 'Keep?' }, verifiedPass: true });
  assert.match(both, /data-extra-badges=warn:Needs decision\|ok:Verified\|default:Blocked/);
  assert.match(both, /data-badge=running/);
  assert.doesNotMatch(option(work), /Verified/);
  for (const plain of [option(undefined), option(work, 'closed')])
    assert.doesNotMatch(plain, /3\/7|data-progress=\d/);
});
