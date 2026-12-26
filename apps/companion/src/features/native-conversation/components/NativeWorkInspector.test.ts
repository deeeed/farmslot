import assert from 'node:assert/strict';
import test, { mock, type TestContext } from 'node:test';

import React, { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';

import {
  Methods,
  type NativeSessionInfo,
  type NativeSessionObservableWork,
  type NativeSessionWorkDetail,
} from '@farmslot/protocol';

import { bottomSheetStub } from '../../../components/bottom-sheet.fixtures';
import { installMinimalDom } from '../../../components/minimal-dom.fixtures';
import { waitFor } from '../../../components/wait-for.fixtures';
import { nativeLaunchRequest } from '../../../lib/native-profile';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  style?: unknown;
  onPress?: () => void;
  onChangeText?: (text: string) => void;
  onValueChange?: (value: boolean) => void;
}

// Platform stub: react-native primitives render as plain elements so the markup can be read.
const primitive = (tag: string) => (props: PrimitiveProps) =>
  React.createElement(tag, { 'data-testid': props.testID }, props.children);
// The latest props of each named control, so a test can act on it as a person would.
const controls = new Map<string | undefined, PrimitiveProps>();
const control = (tag: string) => (props: PrimitiveProps) => {
  controls.set(props.testID, props);
  return primitive(tag)(props);
};
let dismissed: (() => void) | undefined;
const press = (testID: string) => act(() => controls.get(testID)?.onPress?.());
/** Opens the sheet and waits for it: even a loaded module takes `React.lazy` more than one turn. */
async function openInspector() {
  await import('./NativeWorkInspectorSheet');
  controls.delete('companion-work-tab-steps');
  await act(async () => press('companion-work-inspector-toggle'));
  await waitFor(
    () => controls.has('companion-work-tab-steps'),
    'the lazy Work Inspector is on screen',
  );
}
mock.module('react-native', {
  namedExports: {
    Image: primitive('i'),
    Linking: { openURL: async () => undefined },
    Pressable: control('button'),
    ScrollView: primitive('div'),
    StyleSheet: { create: (styles: unknown) => styles },
    Switch: control('i'),
    Text: control('span'),
    TextInput: control('i'),
    View: primitive('div'),
  },
});
mock.module('../../../components/BottomSheet', {
  namedExports: bottomSheetStub(primitive('section'), (props) => {
    dismissed = props.onDismiss;
  }),
});
// The view state and the shared reads, held by the test instead of a route and a gateway.
mock.module('../../../components/view-state', {
  namedExports: { useViewChoice: () => React.useState<string>('closed') },
});
const reads = new Map<string, { data?: unknown; error?: Error }>();
const answered = new Map<string, { data?: unknown; error?: Error }>();
mock.module('../../../hooks/useResourceQuery', {
  namedExports: {
    // As the shared cache: a past unit's answer is kept for that very query.
    useResourceQuery: (query?: { id: string; method: string; params: { unitId?: string } }) => {
      if (!query) return {};
      const past = reads.get(query.params.unitId ?? '');
      if (past && !answered.has(query.id)) answered.set(query.id, past);
      return answered.get(query.id) ?? reads.get(query.method) ?? {};
    },
  },
});
mock.module('../../../lib/use-workspace-render-access', {
  namedExports: { useWorkspaceRenderAccess: () => 'farm' },
});
mock.module('../../../components/ui/SegmentedControl', {
  namedExports: {
    SegmentedControl: (props: {
      options: { value: string; label: string; testID: string }[];
      onChange: (value: string) => void;
    }) =>
      props.options.map(({ value, label, testID }) =>
        React.createElement(
          control('button'),
          { key: value, testID, onPress: () => props.onChange(value) },
          label,
        ),
      ),
  },
});

const linkedDrop = {
  id: 'drop-aaaa1111',
  kind: 'text',
  text: 'Proof for PR #7',
  principalId: 'p',
  createdAt: '2026-01-01T00:00:00.000Z',
};
const pushed: unknown[] = [];
const retried: string[] = [];
mock.module('expo-router', {
  namedExports: { router: { push: (href: unknown) => void pushed.push(href) } },
});
mock.module('../../../lib/resource-cache', {
  namedExports: {
    getResourceNativeOwnerId: () => 'owner-1',
    getResourceCache: () => ({
      retry: async (query: { id: string }) => void retried.push(query.id),
    }),
  },
});
mock.module('../../native-files/NativeDiffView', {
  namedExports: {
    NativeDiffView: ({ diffText }: { diffText: string }) =>
      React.createElement('span', undefined, diffText),
  },
});
mock.module('./NativeLinkedWorkRows', {
  namedExports: {
    NativeLinkedWorkRows: ({ children }: { children: (drops?: unknown) => ReactNode }) =>
      children([linkedDrop]),
  },
});

mock.module('../../review-dispatch/ReviewDispatchPicker', {
  namedExports: { ReviewDispatchPicker: primitive('i') },
});
mock.module('./NativeProfilePicker', { namedExports: { NativeProfilePicker: primitive('i') } });

const work: NativeSessionObservableWork = {
  id: 'f'.repeat(32),
  title: 'Lane task',
  state: 'running',
  done: 1,
  total: 2,
  currentStep: 'Write tests',
  verifiedPass: false,
  updatedAt: 1_797_900_000_000,
};
const steps: NonNullable<NativeSessionObservableWork['steps']> = [
  { id: 'a', title: 'Plan', status: 'done' },
  { id: 'b', title: 'Write tests', status: 'in_progress' },
];

const session: NativeSessionInfo = {
  id: 'session-1',
  generation: 'gen-1',
  hostPid: 1,
  runner: 'claude',
  nativeSessionId: 'ns-1',
  ownerPrincipalId: 'owner-1',
  executionNodeId: 'local',
  accountContextId: 'ambient',
  cwd: '/dev/app',
  executable: 'claude',
  version: '1',
  mode: 'default',
  accountMode: 'native',
  state: 'running',
  journalBytes: 600 * 1024 * 1024,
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
const LOG = { name: 'run.log', sha256: 'd'.repeat(64), bytes: 2048 };
const HEAD = 'a1b2c3d4e5f6';
const detail: NativeSessionWorkDetail = {
  summary: { ...work, steps },
  steps: [{ ...steps[0]!, note: 'Agreed on it', files: ['src/plan.ts'] }, steps[1]!],
  asks: [
    {
      id: 'q2',
      status: 'resolved',
      prompt: 'Keep rows?',
      options: [{ key: 'yes', label: 'Yes, keep' }],
      chosen: 'yes',
      at: '2026-01-01T00:00:00.000Z',
    },
  ],
  proof: {
    digest: 'e'.repeat(64),
    byteIntegrity: 'verified',
    targetMatch: 'match',
    executionOutcome: 'passed',
    reasons: [],
    run: {
      command: 'yarn test',
      exitCode: 0,
      headSha: HEAD,
      dirty: false,
      log: LOG,
      attachments: [],
    },
    breakPaths: { caught: 3, total: 3 },
  },
  git: {
    branch: 'feat/x',
    headSha: HEAD,
    dirtyFiles: [{ path: 'src/a.ts', status: 'M' }],
    dirtyCount: 3,
    signature: { kind: 'ssh', status: 'valid' },
  },
};

function mountDom(t: TestContext) {
  const dom = installMinimalDom();
  const root = createRoot(dom.container);
  t.after(() => {
    act(() => root.unmount());
    dom.restore();
  });
  return { root, text: () => dom.container.textContent ?? '' };
}

test('the active step opens the sheet, which follows the unit and its tab', async (t) => {
  const { NativeWorkInspectorButton } = await import('./NativeWorkInspectorButton');
  reads.clear();
  reads.set(Methods.NATIVE_SESSION_WORK_READ, { data: { work: detail } });
  const { root, text } = mountDom(t);
  let rolled = 0;
  const onRollOver = () => void rolled++;
  const show = (value: NativeSessionObservableWork) =>
    act(async () =>
      root.render(
        React.createElement(NativeWorkInspectorButton, { session, work: value, onRollOver }),
      ),
    );
  await show({ ...work, steps });
  assert.match(text(), /1\/2.*Write tests.*Running/);
  assert.doesNotMatch(text(), /feat\/x/);
  await openInspector();
  assert.doesNotMatch(text(), /Open chat/, 'its chat is already on screen');
  assert.match(text(), /local · feat\/x.*✓PlanDone · 1 file.*●Write testsIn progress/);
  press('companion-work-step-a');
  assert.match(text(), /Agreed on it.*src\/plan\.ts/);

  press('companion-work-tab-proofs');
  assert.match(text(), /Checked by this node.*Reported by the agent.*3\/3 caught.*yarn test/);
  const artifact = { ...LOG, kind: 'text', text: 'all green', truncated: false };
  reads.set(Methods.NATIVE_SESSION_WORK_READ, { data: { work: detail, artifact } });
  press('companion-work-artifact-run.log');
  assert.match(text(), /all green/);

  press('companion-work-tab-git');
  assert.match(text(), /feat\/x @ a1b2c3d.*SSH signed · valid.*src\/a\.tsmodified.*and 2 more/);

  // The next revision is still loading, then the node answers that it has no unit to show.
  press('companion-work-tab-proofs');
  assert.match(text(), /Checked by this node/);
  const next = { ...work, steps, seq: 2 };
  reads.set(Methods.NATIVE_SESSION_WORK_READ, {});
  await show(next);
  assert.match(text(), /Updating.*Reported by the agent/);
  assert.doesNotMatch(text(), /Checked by this node/);
  reads.set(Methods.NATIVE_SESSION_WORK_READ, { data: { work: null } });
  await show({ ...next });
  assert.doesNotMatch(text(), /Reported by the agent|feat\/x/);
  reads.set(Methods.NATIVE_SESSION_WORK_READ, { data: { work: detail } });
  await show({ ...work, steps });

  press('companion-work-tab-health');
  assert.match(
    text(),
    /600\.0 MB.*does not fill host memory.*Replace session.*Keep rows\?.*Chose: Yes, keep/,
  );
  press('companion-work-roll-over');
  assert.equal(rolled, 0, 'the other sheet waits until this one has left');
  act(() => dismissed?.());
  assert.equal(rolled, 1);
  act(() => dismissed?.());
  assert.equal(rolled, 1, 'a plain close rolls nothing over');
});

test('a worktree outside the pool shows its diffs, its files and its PR with the Drops', async (t) => {
  const { NativeWorkInspectorSheet } = await import('./NativeWorkInspectorSheet');
  const { NativeWorkWorkspace } = await import('./NativeWorkWorkspace');
  assert.ok(NativeWorkWorkspace);
  reads.clear();
  pushed.length = 0;
  reads.set(Methods.NATIVE_SESSION_WORKSPACE_CHANGES, {
    data: { files: [{ path: 'src/a.ts', status: 'M', additions: 2, deletions: 1 }] },
  });
  reads.set(Methods.NATIVE_SESSION_WORKSPACE_DIFF, {
    data: { path: 'src/a.ts', diff: '+new line' },
  });
  reads.set(Methods.NATIVE_SESSION_WORKSPACE_LIST, {
    data: {
      entries: [{ path: 'README.md', name: 'README.md', directory: false }],
      truncated: false,
    },
  });
  const { root, text } = mountDom(t);
  const calls: string[] = [];
  const pr = {
    host: 'github.com',
    repo: 'acme/app',
    number: 7,
    url: 'https://github.com/acme/app/pull/7',
  };
  let unit = work;
  const linked: NativeSessionInfo = {
    ...session,
    project: { id: 'app-farm', label: 'app', repo: 'acme/app' },
    workLinks: {
      repo: 'acme/app',
      prs: [{ ...pr, source: 'manual', attachedAt: '2026-01-01T00:00:00.000Z' }],
      tickets: [],
      runIds: [],
      dropIds: ['drop-aaaa1111'],
    },
  };
  const show = (tab: 'git' | 'proofs') =>
    act(async () =>
      root.render(
        React.createElement(NativeWorkInspectorSheet, {
          session: linked,
          work: unit,
          visible: true,
          tab,
          onTab: (next) => void calls.push(next),
          onClose: () => void calls.push('close'),
        }),
      ),
    );
  await show('proofs');
  await waitFor(() => /Proof for PR #7/.test(text()), 'the Drop by its name');
  assert.match(text(), /Nothing checked by the node yet.*did not check them.*Proof for PR #7/);
  assert.doesNotMatch(text(), /No proof yet/);

  await show('git');
  await waitFor(() => controls.has('companion-work-change-src/a.ts'), 'the changed files');
  await waitFor(() => /1 drop/.test(text()), 'the Drops of the PR');
  assert.match(text(), /Open in project slotLooking for a free slot/);
  press('companion-work-open-slot');
  assert.deepEqual(pushed, [], 'nothing opens before a slot is known');
  const slot = { slot: 'app-1', project: 'app-farm', lifecycle: 'ready', enabled: true };
  reads.set(Methods.FLEET_STATUS, { data: { fleet: { slots: [slot] } } });
  await show('git');
  assert.match(text(), /Project app.*src\/a\.ts\+2 −1.*acme\/app#7.*1 drop/);
  await act(async () => press('companion-work-change-src/a.ts'));
  await waitFor(() => /\+new line/.test(text()), 'the diff');
  assert.deepEqual(retried, []);
  unit = { ...work, seq: (work.seq ?? 0) + 1 };
  await show('git');
  assert.equal(retried.length, 2, 'a write to the unit reads the files and the open diff again');
  await act(async () => press('companion-work-view-files'));
  press('companion-work-entry-README.md');
  press('companion-work-open-slot');
  assert.deepEqual(calls, ['close', 'close']);
  assert.deepEqual(pushed, [
    {
      pathname: '/native-file',
      params: {
        sessionId: 'session-1',
        executionNodeId: 'local',
        path: 'README.md',
        cwd: '/dev/app',
      },
    },
    { pathname: '/workspace/slot/[slotId]/slot', params: { slotId: 'app-1' } },
  ]);
});

test('outside its chat the sheet offers Open chat, which waits until the sheet has left', async (t) => {
  const { NativeWorkInspectorSheet } = await import('./NativeWorkInspectorSheet');
  reads.clear();
  const { root, text } = mountDom(t);
  const calls: string[] = [];
  const blocked = { ...work, state: 'blocked' as const, ask: { text: 'Keep rows?' } };
  const show = (visible: boolean) =>
    act(async () =>
      root.render(
        React.createElement(NativeWorkInspectorSheet, {
          session,
          work: blocked,
          visible,
          tab: 'steps',
          onTab: () => undefined,
          onClose: () => void calls.push('close'),
          onOpenChat: () => void calls.push('open chat'),
        }),
      ),
    );
  await show(true);
  assert.match(text(), /Blocked.*Open chat.*Needs decision/, 'above the question');
  press('companion-work-open-chat');
  assert.deepEqual(calls, ['close']);
  act(() => dismissed?.());
  act(() => dismissed?.());
  assert.deepEqual(calls, ['close', 'open chat']);

  await show(false);
  await show(true);
  press('companion-work-open-chat');
  await show(false);
  await show(true);
  await show(false);
  act(() => dismissed?.());
  assert.deepEqual(calls, ['close', 'open chat', 'close'], 'reopened, a plain close opens nothing');
});

test('a finished unit collapses once a newer turn runs, and past units open with buttons', async (t) => {
  const { NativeWorkInspectorButton } = await import('./NativeWorkInspectorButton');
  reads.clear();
  const done = { ...work, steps, state: 'done' as const, unitCount: 2 };
  const past = { ...done, id: 'e'.repeat(32), title: 'Before' };
  const history = [done, past];
  reads.set(Methods.NATIVE_SESSION_WORK_READ, {
    data: { work: { ...detail, summary: done }, history },
  });
  const pastSteps = [{ ...steps[0]!, note: 'Long ago' }, steps[1]!];
  reads.set(past.id, {
    data: { work: { ...detail, summary: past, steps: pastSteps }, history },
  });
  const { root, text } = mountDom(t);
  const show = (value: NativeSessionObservableWork, minutes: number) => {
    const turnStartedAt = new Date(work.updatedAt + minutes * 60_000).toISOString();
    return act(async () =>
      root.render(
        React.createElement(NativeWorkInspectorButton, {
          session: { ...session, turnStartedAt },
          work: value,
        }),
      ),
    );
  };
  await show({ ...work, steps }, 1);
  assert.match(text(), /1\/2.*Write tests.*Running/);
  await show(done, -1);
  assert.match(text(), /Lane task.*Done/);
  assert.doesNotMatch(text(), /Work ·/);
  await show(done, 1);
  assert.equal(text(), 'Work · 2 done');

  await openInspector();
  assert.match(text(), /Lane task.*Current.*Before/);
  press('companion-work-step-a');
  assert.match(text(), /Agreed on it/);
  await act(async () => press(`companion-work-unit-${past.id}`));
  // React Native text is black unless a style says otherwise, which the dark sheet would hide.
  const { colors } = await import('../../../lib/theme');
  const title = controls.get('companion-work-unit-title');
  assert.equal(title?.children, 'Before');
  assert.equal(Object.assign({}, ...[title?.style].flat()).color, colors.textPrimary);
  press('companion-work-step-a');
  assert.match(text(), /Long ago/);
  assert.doesNotMatch(text(), /Agreed on it/);
  await act(async () => press(`companion-work-unit-${done.id}`));
  assert.doesNotMatch(text(), /Long ago/);

  // Its evidence went away meanwhile: the held Verified is not what a new pick shows.
  const pickPast = async (freshness: 'verified' | 'unverified') => {
    const summary = { ...past, freshness, verifiedPass: freshness === 'verified' };
    reads.set(past.id, { data: { work: { ...detail, summary }, history } });
    await act(async () => press(`companion-work-unit-${done.id}`));
    t.mock.timers.tick(1_000);
    await act(async () => press(`companion-work-unit-${past.id}`));
  };
  t.mock.timers.enable({ apis: ['Date'], now: work.updatedAt });
  await pickPast('verified');
  assert.match(text(), /Verified/);
  await pickPast('unverified');
  assert.doesNotMatch(text(), /Verified/);
});

test('an open question is pinned, and an older node still shows the steps', async (t) => {
  const { NativeWorkInspectorButton } = await import('./NativeWorkInspectorButton');
  reads.clear();
  reads.set(Methods.NATIVE_SESSION_WORK_READ, {
    error: new Error('Unknown native session method'),
  });
  const { root, text } = mountDom(t);
  const asking = { ...work, state: 'blocked' as const, steps, ask: { text: 'Keep rows?' } };
  await act(async () =>
    root.render(React.createElement(NativeWorkInspectorButton, { session, work: asking })),
  );
  await openInspector();
  assert.match(text(), /Needs decisionKeep rows\?.*runs an older Farmslot.*PlanDone/);
});

test('New Chat asks for Observable Work only when it is switched on', () => {
  const context = { cwd: '/dev/app' };
  const launch = {
    runner: 'codex' as const,
    mode: 'default' as const,
    effort: null,
    profile: undefined,
  };
  assert.equal(
    nativeLaunchRequest(context, { ...launch, observableWork: true }).observableWork,
    true,
  );
  assert.deepEqual(nativeLaunchRequest(context, { ...launch, observableWork: false }), {
    executionNodeId: 'local',
    cwd: '/dev/app',
    runner: 'codex',
    mode: 'default',
  });
});

test('the New Chat switch reaches the start request', async (t) => {
  const { NativeSessionLauncher } = await import('./NativeSessionLauncher');
  const dom = installMinimalDom();
  const root = createRoot(dom.container);
  t.after(() => {
    act(() => root.unmount());
    dom.restore();
  });
  const created: unknown[][] = [];
  const nothing = () => undefined;
  act(() =>
    root.render(
      React.createElement(NativeSessionLauncher, {
        creationViewModel: {
          catalog: undefined,
          choices: [],
          contextKey: '',
          customCwd: '',
          custom: false,
          executionPicker: undefined,
          contextIndex: -1,
          contextUnavailable: false,
          runner: 'codex',
          model: '',
          mode: 'default',
          loading: false,
          profiles: {
            visible: false,
            profiles: [],
            selected: undefined,
            status: undefined,
            readIssue: undefined,
            error: '',
            reason: undefined,
            loading: false,
            ready: true,
          },
          creating: false,
          controlsDisabled: false,
          catalogError: '',
          error: '',
          canCreate: true,
        },
        creationActions: {
          create: async (...args) => {
            created.push(args);
            return undefined;
          },
          profiles: { choose: nothing, refresh: nothing, validate: async () => undefined },
          selectChoice: nothing,
          selectCustomCwd: nothing,
          selectEffort: nothing,
          selectContext: nothing,
          selectRunner: nothing,
          selectModel: nothing,
          selectMode: nothing,
          refresh: nothing,
        },
        sessions: [],
        unavailable: [],
        ready: false,
        copilotIdentityPending: false,
        onSelect: nothing,
      }),
    ),
  );
  act(() => controls.get('companion-native-prompt')?.onChangeText?.('hi'));
  press('companion-native-create');
  act(() => controls.get('companion-native-observable-work')?.onValueChange?.(true));
  press('companion-native-create');
  assert.deepEqual(created, [
    ['hi', { observableWork: false }],
    ['hi', { observableWork: true }],
  ]);
});
