import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import React, { act, type ReactNode, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';

import type { NativeRunnerOption, NativeSessionInfo } from '@farmslot/protocol';

import { bottomSheetStub } from '../../../components/bottom-sheet.fixtures';
import { installMinimalDom } from '../../../components/minimal-dom.fixtures';

import type { NativeSessionRolloverProps } from './NativeSessionRollover';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  disabled?: boolean;
  onPress?: () => void;
}

/** Props of the elements on screen, by testID. */
const shown = new Map<string, PrimitiveProps>();
function Primitive({ children, ...rest }: PrimitiveProps) {
  const { testID } = rest;
  useLayoutEffect(() => {
    if (!testID) return;
    shown.set(testID, rest);
    return () => void shown.delete(testID);
  });
  return React.createElement('div', {}, children);
}
const settle = () =>
  act(async () => {
    await setImmediate();
  });
const press = (testID: string, times = 1) =>
  act(async () => {
    const target = shown.get(testID);
    assert.ok(target?.onPress, `${testID} is on screen`);
    for (let i = 0; i < times; i += 1) if (!target.disabled) target.onPress();
    await setImmediate();
  });

mock.module('react-native', {
  namedExports: {
    Pressable: Primitive,
    StyleSheet: { create: (styles: unknown) => styles },
    Text: Primitive,
    TextInput: Primitive,
    View: Primitive,
  },
});
let dismiss: (() => void) | undefined;
let dismissible: boolean | undefined;
let dismissHealth: (() => void) | undefined;
mock.module('../../../components/BottomSheet', {
  // The health sheet comes first; the rollover's is the last one drawn.
  namedExports: bottomSheetStub(Primitive, (props) => {
    if (props.testID === 'companion-native-session-health-sheet') dismissHealth = props.onDismiss;
    dismiss = props.onDismiss;
    dismissible = props.dismissible;
  }),
});

interface Call {
  method: string;
  params: { sessionId: string; model?: string | null };
  answer: (error?: string) => void;
}
const calls: Call[] = [];
const connection = {
  status: 'connected',
  principalId: 'owner-1',
  client: {
    request: (method: string, params: Call['params']) =>
      new Promise((resolve, reject) =>
        calls.push({
          method,
          params,
          answer: (error) =>
            error
              ? reject(new Error(error))
              : resolve({
                  session: makeSession(
                    params.sessionId,
                    params.model ? { model: params.model } : {},
                  ),
                  state: 'accepted',
                  accepted: true,
                }),
        }),
      ),
  },
};
mock.module('../../../store/connection', {
  namedExports: {
    useConnectionStore: (select: (state: typeof connection) => unknown) => select(connection),
  },
});

const runners: NativeRunnerOption[] = [
  {
    runner: 'claude',
    models: ['claude-opus-4', 'claude-sonnet-4'],
    defaultModel: 'claude-opus-4',
    modes: ['default'],
  },
  { runner: 'codex', models: ['gpt-a'], defaultModel: 'gpt-a', modes: ['default'] },
];
const catalog = { status: 'ready', data: { runners, contexts: [], sessionTargets: true } };
mock.module('../use-native-target-catalog', {
  namedExports: {
    useNativeTargetCatalog: () => catalog,
  },
});
/** The account choice for the target runner; its own reads are covered elsewhere. */
const account = { ready: true };
mock.module('../use-native-profile-selection', {
  namedExports: {
    useNativeProfileSelection: () => ({
      viewModel: { visible: false, ready: account.ready },
      actions: {},
    }),
  },
});
mock.module('../../review-dispatch/use-review-dispatch-catalog', {
  namedExports: {
    useReviewDispatchCatalog: (_model: unknown, onChange?: () => void) => ({
      error: null,
      change: (edit: () => void) => {
        edit();
        onChange?.();
      },
    }),
  },
});
mock.module('../../../store/held-connection', {
  namedExports: { heldConnectionCurrent: () => true },
});

const MIB = 1024 * 1024;
const PILL = 'companion-native-session-health-pill';
const OPEN = 'companion-native-session-health-sheet-rollover';
const CONFIRM = 'companion-native-session-rollover-confirm';
const SHEET = 'companion-native-session-rollover-sheet';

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
    cwd: '/tmp/workspace',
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

async function mount(session: NativeSessionInfo, offered = true, listed = true) {
  calls.length = 0;
  const opened: string[] = [];
  const { NativeSessionRollover, useRolloverPanel } = await import('./NativeSessionRollover');
  const Rollover = (props: Omit<NativeSessionRolloverProps, 'panel'>) =>
    React.createElement(NativeSessionRollover, {
      ...props,
      panel: useRolloverPanel(props.session, props.onRolledOver),
    });
  const { container, restore } = installMinimalDom();
  const root = createRoot(container);
  const render = (next: NativeSessionInfo, bannerHidden = false) =>
    act(async () =>
      root.render(
        React.createElement(Rollover, {
          session: next,
          sessions: listed ? [next] : [],
          messages: [
            { kind: 'user', text: 'fix the login' },
            { kind: 'assistant', text: 'Login fixed.' },
          ],
          contextFill: null,
          bannerHidden,
          ready: next.state !== 'closed',
          onRolledOver: offered ? (successor) => void opened.push(successor.id) : undefined,
        }),
      ),
    );
  await render(session);
  return {
    opened,
    render,
    text: () => container.textContent ?? '',
    close: async () => {
      await act(async () => root.unmount());
      restore();
    },
  };
}
const answer = async (error?: string) => {
  calls.at(-1)?.answer(error);
  await settle();
};
/** From the quiet pill, through its details sheet, to the rollover sheet once that one is gone. */
const openRollover = async () => {
  await press(PILL);
  await press(OPEN);
  await act(async () => dismissHealth?.());
};
const steps = () => calls.map((call) => call.method.split('.').at(-1));

test('the alert and its rollover show above 512 MB only', async () => {
  const view = await mount(makeSession('limit', { journalBytes: 512 * MIB }));
  assert.equal(shown.has(PILL), false);
  assert.equal(shown.has(OPEN), false);
  await view.render(makeSession('limit', { journalBytes: 512 * MIB + 1 }));
  assert.equal(shown.has(PILL), true);
  assert.equal(shown.has('companion-native-session-rollover-open'), false);
  await press(PILL);
  assert.equal(shown.has(OPEN), true);
  await view.close();

  const elsewhere = await mount(makeSession('limit', { journalBytes: 600 * MIB }), false);
  await press(PILL);
  assert.equal(shown.has(OPEN), false);
  await elsewhere.close();
});

test('a double tap starts one successor, which opens after the old session closed and the sheet left', async () => {
  const session = makeSession('double', { name: 'lead', journalBytes: 640 * MIB });
  const view = await mount(session);
  assert.doesNotMatch(view.text(), /Replace session/, 'the quiet pill stands alone');
  await openRollover();
  assert.equal(calls.length, 0);
  assert.match(view.text(), /Replace session "lead"\?/);
  assert.match(view.text(), /640\.0 MB session log/);

  await press(CONFIRM, 2);
  assert.deepEqual(steps(), ['ensure']);
  assert.match(
    calls[0]!.params.sessionId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  // The sheet stays until the new session can open from it.
  assert.equal(dismissible, false);
  await press('companion-native-session-rollover-close');
  assert.equal(shown.has(SHEET), true);
  await answer();
  await answer();
  // The old session closes under the sheet, which hides the banner but must not end the rollover.
  await view.render({ ...session, state: 'closed' }, true);
  assert.equal(shown.has(SHEET), true);
  await answer();
  await answer();
  assert.deepEqual(steps(), ['ensure', 'send', 'close', 'rename']);
  assert.equal(shown.has(SHEET), false);
  assert.deepEqual(view.opened, []);
  dismiss?.();
  assert.deepEqual(view.opened, [calls[0]!.params.sessionId]);
  await view.close();
});

test('an error stays on the sheet, and a retry reuses the reserved session', async () => {
  const view = await mount(makeSession('retry', { journalBytes: 600 * MIB }));
  await openRollover();
  await press(CONFIRM);
  await answer('timed out');
  assert.match(view.text(), /was not confirmed.*: timed out/);
  assert.match(view.text(), /Retry/);
  await press(CONFIRM);
  assert.deepEqual(steps(), ['ensure', 'ensure']);
  assert.equal(calls[0]!.params.sessionId, calls[1]!.params.sessionId);
  await answer();
  await answer();
  await answer('host is busy');
  assert.match(view.text(), /could not be closed: host is busy/);
  await press('companion-native-session-rollover-open-successor');
  dismiss?.();
  assert.deepEqual(view.opened, [calls[0]!.params.sessionId]);
  await view.close();
});

test('once the old session closed, closing the sheet opens the new one', async () => {
  const session = makeSession('renamed', { name: 'lead', journalBytes: 600 * MIB });
  const view = await mount(session);
  await openRollover();
  await press(CONFIRM);
  for (let step = 0; step < 3; step += 1) await answer();
  await view.render({ ...session, state: 'closed' }, true);
  await answer('name is taken');
  assert.match(view.text(), /could not take the name "lead": name is taken/);
  await press('companion-native-session-rollover-close');
  dismiss?.();
  assert.deepEqual(view.opened, [calls[0]!.params.sessionId]);
  await view.close();
});

test('nothing starts before the inventory names the session, its parent and its lanes', async () => {
  const view = await mount(makeSession('unlisted', { journalBytes: 600 * MIB }), true, false);
  await openRollover();
  assert.equal(shown.get(CONFIRM)?.disabled, true);
  await view.close();
});

test('a close whose answer was lost continues once the session shows as closed', async () => {
  const session = makeSession('lost', { name: 'lead', journalBytes: 600 * MIB });
  const view = await mount(session);
  await openRollover();
  await press(CONFIRM);
  await answer();
  await answer();
  await answer('timed out');
  await view.render({ ...session, state: 'closed' }, true);
  await press(CONFIRM);
  await answer();
  await answer();
  assert.deepEqual(steps(), ['ensure', 'send', 'close', 'ensure', 'rename']);
  dismiss?.();
  assert.deepEqual(view.opened, [calls[0]!.params.sessionId]);
  await view.close();
});

test('continuing in another runner waits for its account and hands over the last messages', async () => {
  const view = await mount(makeSession('elsewhere', { name: 'lead', journalBytes: 600 * MIB }));
  await openRollover();
  account.ready = false;
  await press('companion-native-session-rollover-elsewhere');
  assert.match(view.text(), /Continue "lead" on codex\?/);
  assert.equal(shown.get(CONFIRM)?.disabled, true);
  account.ready = true;
  await press('companion-native-continue-model-0-gpt-a');
  assert.match(view.text(), /codex · gpt-a/);
  await press(CONFIRM);
  assert.partialDeepStrictEqual(calls[0]!.params, {
    runner: 'codex',
    model: 'gpt-a',
    continuesSessionId: 'elsewhere',
  });
  // The plan is fixed once an attempt began, and the sheet says what it is.
  assert.equal(shown.has('companion-native-continue-model-0-gpt-a'), false);
  assert.match(view.text(), /codex · gpt-a/);
  await answer();
  assert.match(
    JSON.stringify(calls[1]!.params),
    /User: fix the login\\n- Assistant: Login fixed\./,
  );
  await view.close();
});

test('the header model changes between turns only, and shows the new one at once', async () => {
  calls.length = 0;
  const { NativeSessionModelButton } = await import('./NativeSessionModelSheet');
  const { container, restore } = installMinimalDom();
  const root = createRoot(container);
  const render = (session: NativeSessionInfo) =>
    act(async () => root.render(React.createElement(NativeSessionModelButton, { session })));
  const APPLY = 'companion-native-model-apply';
  const SONNET = 'companion-native-model-model-0-claude-sonnet-4';

  await render(makeSession('model', { state: 'running', effort: 'high' }));
  assert.match(container.textContent ?? '', /claude-opus-4 · high/);
  await press('companion-native-model-toggle');
  assert.equal(shown.get(SONNET)?.disabled, true);
  assert.match(container.textContent ?? '', /Wait for the current turn to finish/);

  await render(makeSession('model'));
  assert.equal(shown.get(APPLY)?.disabled, true, 'nothing changed yet');
  await press(SONNET);
  await press(APPLY, 2);
  assert.deepEqual(
    calls.map(({ method, params }) => [method, params]),
    [
      [
        'native.session.setModel',
        { sessionId: 'model', executionNodeId: 'local', model: 'claude-sonnet-4' },
      ],
    ],
  );
  await answer('runner is busy');
  assert.match(container.textContent ?? '', /runner is busy/);
  await press(APPLY);
  await answer();
  assert.equal(shown.has(APPLY), false);
  assert.match(container.textContent ?? '', /claude-sonnet-4/);

  await render(makeSession('model', { workerManaged: true }));
  assert.equal(shown.has('companion-native-model-toggle'), false);
  await act(async () => root.unmount());
  restore();
});
