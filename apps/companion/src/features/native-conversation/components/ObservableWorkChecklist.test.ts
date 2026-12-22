import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';

import type { NativeSessionObservableWork } from '@farmslot/protocol';

import { bottomSheetStub } from '../../../components/bottom-sheet.fixtures';
import { installMinimalDom } from '../../../components/minimal-dom.fixtures';
import { nativeLaunchRequest } from '../../../lib/native-profile';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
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
const press = (testID: string) => act(() => controls.get(testID)?.onPress?.());
mock.module('react-native', {
  namedExports: {
    Pressable: control('button'),
    ScrollView: primitive('div'),
    StyleSheet: { create: (styles: unknown) => styles },
    Switch: control('i'),
    Text: primitive('span'),
    TextInput: control('i'),
    View: primitive('div'),
  },
});
mock.module('../../../components/BottomSheet', {
  namedExports: bottomSheetStub(primitive('section')),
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

test('only a unit with named steps opens a list', async () => {
  const { ObservableWorkChecklist } = await import('./ObservableWorkChecklist');
  const markup = (value: NativeSessionObservableWork) =>
    renderToStaticMarkup(React.createElement(ObservableWorkChecklist, { work: value }));
  const scalar = markup(work);
  assert.match(scalar, /1\/2.*Write tests.*Running/);
  assert.doesNotMatch(scalar, /companion-observable-work/);
  const closed = markup({ ...work, steps });
  assert.match(closed, /companion-observable-work-toggle/);
  assert.doesNotMatch(closed, /companion-observable-work-sheet/);
});

test('a press opens the list, which then follows the unit', async (t) => {
  const { ObservableWorkChecklist } = await import('./ObservableWorkChecklist');
  const dom = installMinimalDom();
  const root = createRoot(dom.container);
  t.after(() => {
    act(() => root.unmount());
    dom.restore();
  });
  const show = (value: NativeSessionObservableWork) =>
    act(() => root.render(React.createElement(ObservableWorkChecklist, { work: value })));
  const text = () => dom.container.textContent ?? '';
  show({ ...work, steps });
  assert.doesNotMatch(text(), /PlanDone/);
  press('companion-observable-work-toggle');
  assert.match(text(), /✓PlanDone●Write testsIn progress/);
  show({ ...work, done: 2, steps: steps.map((step) => ({ ...step, status: 'done' as const })) });
  assert.match(text(), /✓PlanDone✓Write testsDone/);
  // Neither this unit's steps coming back nor another unit finds the list open.
  show(work);
  show({ ...work, steps });
  assert.doesNotMatch(text(), /PlanDone/);
  press('companion-observable-work-toggle');
  assert.match(text(), /PlanDone/);
  show({ ...work, id: 'e'.repeat(32), steps });
  assert.doesNotMatch(text(), /PlanDone/);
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
    ['hi', false],
    ['hi', true],
  ]);
});
