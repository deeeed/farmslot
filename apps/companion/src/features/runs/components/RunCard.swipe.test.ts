import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';

import type { RunListRow } from '@farmslot/protocol';

import { installMinimalDom } from '../../../components/minimal-dom.fixtures';

import { type PanPoint, recognizePan, straightDrag } from './swipe-pan.fixtures';
import { createOpenSwipeRowTracker, type SwipeGestureOffsets } from './swipe-to-archive-model';

interface PressEvent {
  nativeEvent: { pageX?: number };
}
interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  accessibilityLabel?: string;
  disabled?: boolean;
  pointerEvents?: string;
  style?: unknown;
  onPressIn?: (event: PressEvent) => void;
  onPress?: (event?: PressEvent) => void;
}
interface PanEvent {
  translationX: number;
  velocityX: number;
}

/** Mounted pressables by test id, or by label when they have none. */
const pressables = new Map<string, PrimitiveProps>();
const box = ({ children }: PrimitiveProps) => React.createElement('div', {}, children);
const nothing = () => null;

function Pressable(props: PrimitiveProps) {
  const id = props.testID ?? props.accessibilityLabel ?? '';
  React.useEffect(() => {
    pressables.set(id, props);
    return () => void pressables.delete(id);
  });
  return box(props);
}

class FakePan {
  offsets: Partial<SwipeGestureOffsets> = {};
  start = () => {};
  update = (_event: PanEvent) => {};
  finalize = (_event: PanEvent, _success: boolean) => {};
  activeOffsetX(value: SwipeGestureOffsets['activeOffsetX']) {
    this.offsets.activeOffsetX = value;
    return this;
  }
  failOffsetY(value: SwipeGestureOffsets['failOffsetY']) {
    this.offsets.failOffsetY = value;
    return this;
  }
  onStart(callback: FakePan['start']) {
    this.start = callback;
    return this;
  }
  onUpdate(callback: FakePan['update']) {
    this.update = callback;
    return this;
  }
  onFinalize(callback: FakePan['finalize']) {
    this.finalize = callback;
    return this;
  }
}

let pan: FakePan | null = null;
let offsetOf: () => number = () => 0;
const routes: unknown[] = [];
let haptics = 0;

mock.module('react-native', {
  namedExports: {
    Pressable,
    StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {}, hairlineWidth: 1 },
    Text: box,
    View: box,
  },
});
mock.module('react-native-gesture-handler', {
  namedExports: {
    Gesture: { Pan: () => new FakePan() },
    GestureDetector: ({ gesture, children }: { gesture: FakePan; children: ReactNode }) => {
      pan = gesture;
      return children;
    },
  },
});
mock.module('react-native-reanimated', {
  defaultExport: {
    View: ({ style, children }: PrimitiveProps) => {
      const styles = Array.isArray(style) ? style : [style];
      for (const read of styles) {
        if (typeof read !== 'function') continue;
        const slide = read().transform?.find((entry: object) => 'translateX' in entry);
        if (slide) offsetOf = () => read().transform[0].translateX;
      }
      return box({ children });
    },
  },
  namedExports: {
    Extrapolation: { CLAMP: 'clamp' },
    interpolate: (value: number) => value,
    runOnJS: <T>(callback: T) => callback,
    useAnimatedStyle: <T>(style: () => T) => style,
    useDerivedValue: <T>(read: () => T) => ({
      get value() {
        return read();
      },
    }),
    useSharedValue: <T>(initial: T) => React.useRef({ value: initial }).current,
    withSpring: <T>(value: T) => value,
  },
});
mock.module('expo-router', {
  namedExports: { useRouter: () => ({ push: (href: unknown) => void routes.push(href) }) },
});
mock.module('@expo/vector-icons', { namedExports: { Ionicons: nothing } });
mock.module('../../../lib/haptics', {
  namedExports: { triggerImpactLight: () => void haptics++ },
});
mock.module('../../../components/BeforeAfterPreview', {
  namedExports: { BeforeAfterPreview: nothing },
});
mock.module('../../../components/RunLinkedTickets', {
  namedExports: { RunLinkedTickets: nothing },
});
mock.module('../../../components/RunPipeline', {
  namedExports: {
    RunElapsedTime: nothing,
    RunPipelineLiveContext: React.createContext(false),
    RunPipelineMini: nothing,
  },
});
mock.module('../../../components/RunTitle', { namedExports: { RunTitle: nothing } });
mock.module('../../../components/ui/LivePulseDot', { namedExports: { LivePulseDot: nothing } });
mock.module('./ProjectBadge', { namedExports: { ProjectBadge: nothing } });
mock.module('./RunEvidenceSignals', { namedExports: { RunEvidenceSignals: nothing } });

const runRow = (id: string) =>
  ({
    id,
    project: 'demo',
    ticketOrPr: `T-${id}`,
    flowType: 'dev',
    status: 'done',
    tags: [],
    steps: [],
  }) as Partial<RunListRow> as RunListRow;

async function mountCard(t: { after: (done: () => Promise<void>) => void }) {
  const { RunCard } = await import('./RunCard');
  const dom = installMinimalDom();
  const root = createRoot(dom.container);
  const openRows = createOpenSwipeRowTracker();
  const archived: string[] = [];
  routes.length = 0;
  haptics = 0;
  const show = (id: string) =>
    act(async () =>
      root.render(
        React.createElement(RunCard, {
          run: runRow(id),
          familyRunIndex: 0,
          familyRunCount: 1,
          isFamilyRoot: true,
          isLastFamilyRun: true,
          gatewayUrl: 'ws://gateway.test/ws',
          artifactAuthHeaders: {},
          canArchive: true,
          archiving: false,
          watched: false,
          openRows,
          onToggleWatch: () => undefined,
          onArchive: (run) => void archived.push(run.id),
        }),
      ),
    );
  t.after(async () => {
    await act(async () => root.unmount());
    dom.restore();
  });
  await show('a');
  return {
    archived,
    openRows,
    show,
    offset: () => offsetOf(),
    isOpen: (id = 'a') => pressables.has(`companion-run-swipe-close-${id}`),
    press: (id: string, fromX = 200, toX = fromX) =>
      act(async () => {
        const target = pressables.get(id);
        assert.ok(target, `${id} is on screen`);
        target.onPressIn?.({ nativeEvent: { pageX: fromX } });
        target.onPress?.({ nativeEvent: { pageX: toX } });
      }),
    drag: (path: PanPoint[], velocityX = 0) =>
      act(async () => {
        const gesture = pan!;
        const result = recognizePan(gesture.offsets, path);
        const last = result.state === 'active' ? result.translations.at(-1)! : 0;
        if (result.state === 'active') {
          gesture.start();
          for (const translationX of result.translations) {
            gesture.update({ translationX, velocityX });
          }
        }
        gesture.finalize({ translationX: last, velocityX }, result.state === 'active');
      }),
  };
}

const SWIPE_OPEN = straightDrag(-110, 5);

test('scrolling with sideways drift never moves the card', async (t) => {
  const card = await mountCard(t);
  await card.drag(straightDrag(-120, 300));
  assert.equal(card.offset(), 0);
  assert.equal(card.isOpen(), false);
  assert.equal(haptics, 0);
});

test('a short swipe springs back and does not open the run', async (t) => {
  const card = await mountCard(t);
  await card.drag(straightDrag(-55, 0), -3000);
  assert.equal(card.offset(), 0);
  assert.equal(card.isOpen(), false);
  await card.press('companion-run-a', 200, 170);
  assert.deepEqual(routes, []);
  await card.press('companion-run-a');
  assert.equal(routes.length, 1);
});

test('a deliberate left swipe opens; a tap on the card only closes it', async (t) => {
  const card = await mountCard(t);
  await card.drag(SWIPE_OPEN);
  assert.equal(card.offset(), -84);
  assert.equal(card.isOpen(), true);
  assert.equal(haptics, 1);
  await card.press('companion-run-swipe-close-a');
  assert.equal(card.offset(), 0);
  assert.equal(card.isOpen(), false);
  assert.deepEqual(routes, []);
});

test('a right drag or a list scroll closes an open card', async (t) => {
  const card = await mountCard(t);
  await card.drag(SWIPE_OPEN);
  await card.drag(straightDrag(24, 0));
  assert.equal(card.offset(), 0);
  assert.equal(card.isOpen(), false);
  await card.drag(SWIPE_OPEN);
  assert.equal(card.isOpen(), true);
  await act(async () => card.openRows.closeOpenRow());
  assert.equal(card.offset(), 0);
  assert.equal(card.isOpen(), false);
});

test('the revealed action and the Archive button both archive the run', async (t) => {
  const card = await mountCard(t);
  await card.drag(SWIPE_OPEN);
  await card.press('Archive run T-a');
  assert.deepEqual(card.archived, ['a']);
  assert.equal(card.isOpen(), false);
  await card.press('companion-run-archive-a');
  assert.deepEqual(card.archived, ['a', 'a']);
});

test('a card reused for another run starts closed', async (t) => {
  const card = await mountCard(t);
  await card.drag(SWIPE_OPEN);
  await card.show('b');
  assert.equal(card.offset(), 0);
  assert.equal(card.isOpen('b'), false);
  await card.drag(SWIPE_OPEN);
  await card.press('Archive run T-b');
  assert.deepEqual(card.archived, ['b']);
});
