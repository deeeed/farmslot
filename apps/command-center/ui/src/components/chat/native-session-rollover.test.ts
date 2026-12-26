import assert from 'node:assert/strict';
import test from 'node:test';

import { nothing } from 'lit';

import type { NativeRunnerOption, NativeSessionEvent, NativeSessionInfo } from '@farmslot/protocol';
import { evaluateNativeSessionHealth } from '@farmslot/protocol/native-session-models';

import '../../testing/page-globals.js';

import { litBindings, litButtonClick, litText } from '../../testing/lit-text.js';

import { renderHostSessionHealthBanner } from './native-session-health-banner.js';
import {
  openSessionContinuation,
  renderSessionRolloverButton,
  renderSessionRolloverPanel,
  type SessionRolloverHost,
} from './native-session-rollover.js';

const MIB = 1024 * 1024;
const tick = () => new Promise((resolve) => setImmediate(resolve));

function makeSession(id: string, overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id,
    generation: 'gen-1',
    hostPid: 100,
    runner: 'claude',
    nativeSessionId: 'ns-1',
    ownerPrincipalId: 'owner-1',
    executionNodeId: 'local',
    accountContextId: 'native-local:owner-1',
    cwd: '/tmp/repo',
    executable: 'claude',
    version: '1.0.0',
    model: 'claude-opus-4',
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
      contextCompaction: true,
    },
    ...overrides,
  };
}

/** A view on `session` over a gateway whose answers wait for `settle`. */
function makeHost(session: NativeSessionInfo, overrides: Partial<SessionRolloverHost> = {}) {
  const calls: Array<{ method: string; params: unknown; settle: (error?: string) => void }> = [];
  const opened: string[] = [];
  const seen = { refreshes: 0 };
  const host: SessionRolloverHost = {
    worker: undefined,
    fixedTarget: false,
    compact: false,
    copilotTarget: undefined,
    connected: true,
    historyCurrent: true,
    inventoryCurrent: true,
    session,
    sessions: [session],
    selectedId: session.id,
    selectedNodeId: session.executionNodeId,
    storageScope: 'scope',
    isConnected: true,
    catalog: undefined,
    timeline: () => [],
    selectRouted: (id: string) => void opened.push(id),
    refreshSessions: async () => void (seen.refreshes += 1),
    requestUpdate: () => {},
    updateComplete: Promise.resolve(true),
    renderRoot: { querySelector: () => null } as never,
    api: {
      request: <T>(method: string, params?: unknown) =>
        new Promise<T>((resolve, reject) =>
          calls.push({
            method,
            params,
            settle: (error) =>
              error
                ? reject(new Error(error))
                : resolve({
                    session: makeSession((params as { sessionId: string }).sessionId),
                    state: 'accepted',
                    accepted: true,
                  } as T),
          }),
        ),
    },
    ...overrides,
  };
  const click = (testId: string) =>
    litButtonClick(renderSessionRolloverPanel(host, session), testId)?.();
  return {
    host,
    calls,
    opened,
    seen,
    click,
    text: () => litText(renderSessionRolloverPanel(host, session)),
    open: () =>
      litButtonClick(
        renderSessionRolloverButton(host, session),
        'native-session-rollover-open',
      )?.(),
    answer: async (error?: string) => {
      calls.at(-1)?.settle(error);
      await tick();
    },
  };
}

test('the alert offers a rollover above 512 MB and shows nothing at 512 MB', () => {
  const { host } = makeHost(makeSession('sess-limit'));
  const view = Object.assign(host, {
    canSend: true,
    dispatchCompact: async () => {},
    startNewSessionHere: () => {},
    prepareUnsentDraft: () => {},
    key: (name: string) => name,
  });
  const render = (journalBytes: number) => {
    const session = makeSession('sess-limit', { journalBytes });
    return renderHostSessionHealthBanner(view, session, null, (evaluation) =>
      renderSessionRolloverButton(host, session, evaluation),
    );
  };
  assert.equal(render(512 * MIB), nothing);
  const alert = litText(render(512 * MIB + 1));
  assert.match(alert, /data-testid="native-session-health-pill"/);
  assert.match(alert, /512 MB/);
  // The quiet pill stands alone; its details offer the rollover. A critical pill keeps it beside.
  const offered = /data-testid="native-session-rollover-open"/g;
  assert.doesNotMatch(alert, offered);
  litButtonClick(render(600 * MIB), 'native-session-health-pill')?.();
  assert.equal(litText(render(600 * MIB)).match(offered)?.length, 1);
  // Asking closes the details, from their own button and from the strip's.
  const details = /data-testid="native-session-health-details"/;
  litButtonClick(render(600 * MIB), 'native-session-rollover-open')?.();
  assert.doesNotMatch(litText(render(600 * MIB)), details);
  litButtonClick(render(3072 * MIB), 'native-session-health-summary')?.();
  assert.match(litText(render(3072 * MIB)), details);
  litButtonClick(render(3072 * MIB), 'native-session-rollover-open')?.();
  assert.doesNotMatch(litText(render(3072 * MIB)), details);
  litButtonClick(render(3072 * MIB), 'native-session-health-dismiss')?.();
  const critical = litText(render(3072 * MIB));
  assert.match(critical, /data-testid="native-session-health-pill"/);
  assert.equal(critical.match(offered)?.length, 1);
});

test('the button leads with the journal size only when the alert shows another reason first', () => {
  const session = makeSession('sess-label', { journalBytes: 640.4 * MIB });
  const { host } = makeHost(session);
  const label = (fillPercent: number) =>
    litText(
      renderSessionRolloverButton(
        host,
        session,
        evaluateNativeSessionHealth({ fillPercent, journalBytes: 640.4 * MIB, now: 0 }),
      ),
    );
  assert.match(label(10), />\s*Replace session/);
  assert.match(label(90), /640\.4 MB log · Replace session/);
});

test('workers, the Co-Pilot, compact views and closed sessions offer no rollover', () => {
  const session = makeSession('sess-none');
  const cases: Array<Partial<SessionRolloverHost>> = [
    { fixedTarget: true },
    { compact: true },
    { copilotTarget: { sessionId: session.id, executionNodeId: 'local' } },
  ];
  for (const overrides of cases)
    assert.equal(renderSessionRolloverButton(makeHost(session, overrides).host, session), nothing);
  assert.equal(
    renderSessionRolloverButton(makeHost(session).host, { ...session, state: 'closed' }),
    nothing,
  );
});

test('nothing runs before the confirmation, and a double click starts one successor', async () => {
  const session = makeSession('sess-double', { name: 'lead', journalBytes: 600 * MIB });
  const view = makeHost(session);
  view.open();
  assert.equal(view.calls.length, 0);
  assert.match(view.text(), /Replace session "lead"\?/);
  assert.match(view.text(), /\/tmp\/repo on local · claude · claude-opus-4/);

  const panel = renderSessionRolloverPanel(view.host, session);
  const press = litButtonClick(panel, 'native-session-rollover-confirm');
  press?.();
  press?.();
  assert.deepEqual(
    view.calls.map((call) => call.method),
    ['native.session.ensure'],
  );
  assert.match(view.text(), /Replacing…/);
  assert.deepEqual(litBindings(renderSessionRolloverPanel(view.host, session), '?disabled='), [
    true,
    true,
  ]);
  for (let step = 0; step < 4; step += 1) await view.answer();
  assert.deepEqual(
    view.calls.map((call) => call.method.split('.').at(-1)),
    ['ensure', 'send', 'close', 'rename'],
  );
  assert.equal(view.opened.length, 1);
  assert.equal(view.text(), litText(nothing));
});

test('a failed close is shown with a retry and the new session, and the retry does not start another', async () => {
  const view = makeHost(makeSession('sess-retry'));
  view.open();
  view.click('native-session-rollover-confirm');
  await view.answer();
  await view.answer();
  await view.answer('host is busy');
  assert.match(view.text(), /could not be closed: host is busy/);
  assert.match(view.text(), /Open new session/);
  assert.deepEqual(view.opened, []);

  view.click('native-session-rollover-confirm');
  for (let step = 0; step < 3; step += 1) await view.answer();
  assert.deepEqual(
    view.calls.map((call) => call.method.split('.').at(-1)),
    ['ensure', 'send', 'close', 'ensure', 'send', 'close'],
  );
  assert.equal(view.opened.length, 1);
});

test('a reader who moved to another conversation is not pulled back', async () => {
  const view = makeHost(makeSession('sess-moved'));
  view.open();
  view.click('native-session-rollover-confirm');
  view.host.selectedId = 'elsewhere';
  for (let step = 0; step < 3; step += 1) await view.answer();
  assert.equal(view.calls.length, 3);
  assert.deepEqual(view.opened, []);
});

test('a held copy, or one the inventory does not list yet, cannot start a rollover', () => {
  for (const overrides of [{ historyCurrent: false }, { sessions: [] }]) {
    const view = makeHost(makeSession('sess-held'), overrides);
    view.open();
    view.click('native-session-rollover-confirm');
    assert.equal(view.calls.length, 0);
  }
});

test('leaving the page pauses the rollover before anything is sent or closed', async () => {
  const view = makeHost(makeSession('sess-left'));
  view.open();
  view.click('native-session-rollover-confirm');
  Object.assign(view.host, { isConnected: false });
  await view.answer();
  assert.equal(view.calls.length, 1);
  assert.deepEqual([view.opened, view.seen.refreshes], [[], 0]);
  // Back on the page, the same rollover is there to continue.
  Object.assign(view.host, { isConnected: true });
  assert.match(view.text(), /The replacement paused/);
  view.click('native-session-rollover-confirm');
  for (let step = 0; step < 3; step += 1) await view.answer();
  assert.equal(view.opened.length, 1);
});

test('once the old session closed, closing the panel opens the new one', async () => {
  const view = makeHost(makeSession('sess-name', { name: 'lead' }));
  view.open();
  view.click('native-session-rollover-confirm');
  for (let step = 0; step < 3; step += 1) await view.answer();
  await view.answer('name is taken');
  assert.match(view.text(), /could not take the name "lead": name is taken/);
  view.click('native-session-rollover-cancel');
  assert.equal(view.opened.length, 1);
});

test('a tool policy changed meanwhile stops the close, and the next try starts from the new one', async () => {
  const session = makeSession('sess-policy', { approvalMode: 'bypass' });
  const view = makeHost(session);
  view.open();
  view.click('native-session-rollover-confirm');
  await view.answer();
  Object.assign(view.host, { session: { ...session, approvalMode: 'ask' } });
  await view.answer();
  assert.match(view.text(), /Tool approvals changed since the replacement began/);
  assert.equal(view.calls.length, 2);
});

test('a reader elsewhere pauses the rollover once the session list is no longer live', async () => {
  const view = makeHost(makeSession('sess-stale'));
  view.open();
  view.click('native-session-rollover-confirm');
  Object.assign(view.host, {
    selectedId: 'elsewhere',
    session: undefined,
    inventoryCurrent: false,
  });
  await view.answer();
  assert.equal(view.calls.length, 1);
  assert.match(view.text(), /The replacement paused/);
});

test('a session resumed after a failed close starts a new rollover, not the old retry', async () => {
  const session = makeSession('sess-resumed');
  const view = makeHost(session);
  view.open();
  view.click('native-session-rollover-confirm');
  await view.answer();
  await view.answer();
  await view.answer('host is busy');
  const resumed = makeHost({ ...session, generation: 'gen-2' });
  resumed.open();
  assert.doesNotMatch(resumed.text(), /host is busy|Retry/);
  resumed.click('native-session-rollover-confirm');
  assert.deepEqual(
    resumed.calls.map((call) => call.method),
    ['native.session.ensure'],
  );
});

test('continuing in another runner starts there with the last messages, and needs another runner', async () => {
  const session = makeSession('sess-elsewhere', { name: 'lead' });
  const runner = (id: string, model: string): NativeRunnerOption => ({
    runner: id,
    models: [model],
    defaultModel: model,
    modes: ['default'],
  });
  const claude = runner('claude', 'claude-opus-4');
  assert.equal(
    openSessionContinuation(
      makeHost(session, { catalog: { runners: [claude], contexts: [], sessionTargets: true } })
        .host,
      session,
    ),
    undefined,
  );
  const event: NativeSessionEvent = {
    sessionId: session.id,
    sequence: 1,
    generation: session.generation,
    at: '2026-12-26T00:00:00.000Z',
    type: 'command.submitted',
  };
  const view = makeHost(session, {
    catalog: {
      runners: [claude, runner('codex', 'gpt-a')],
      contexts: [],
      sessionTargets: true,
    },
    timeline: () => [
      { key: 1, kind: 'user', text: 'fix the login', event },
      { key: 2, kind: 'assistant', text: 'Login fixed.', event },
    ],
  });
  openSessionContinuation(view.host, session)?.();
  assert.match(view.text(), /Continue "lead" on codex\?/);
  assert.match(view.text(), /data-testid="native-session-rollover-target"/);
  view.click('native-session-rollover-confirm');
  await view.answer();
  assert.partialDeepStrictEqual(view.calls[0]!.params, {
    runner: 'codex',
    continuesSessionId: session.id,
  });
  assert.match(JSON.stringify(view.calls[1]!.params), /User: fix the login/);
  // Asking again shows where the attempt under way goes, which a retry keeps.
  const again = makeHost(session, view.host);
  again.open();
  assert.match(again.text(), /Continue "lead" on codex\?/);
});
