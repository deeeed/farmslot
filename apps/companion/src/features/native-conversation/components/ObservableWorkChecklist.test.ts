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
}

// Platform stub: react-native primitives render as plain elements so the markup can be read.
const primitive = (tag: string) => (props: PrimitiveProps) =>
  React.createElement(tag, { 'data-testid': props.testID }, props.children);
let press: (() => void) | undefined;
mock.module('react-native', {
  namedExports: {
    Pressable: (props: PrimitiveProps) => {
      if (props.testID === 'companion-observable-work-toggle') press = props.onPress;
      return primitive('button')(props);
    },
    StyleSheet: { create: (styles: unknown) => styles },
    Text: primitive('span'),
    View: primitive('div'),
  },
});
mock.module('../../../components/BottomSheet', {
  namedExports: bottomSheetStub(primitive('section')),
});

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
  act(() => press?.());
  assert.match(text(), /✓PlanDone●Write testsIn progress/);
  show({ ...work, done: 2, steps: steps.map((step) => ({ ...step, status: 'done' as const })) });
  assert.match(text(), /✓PlanDone✓Write testsDone/);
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
