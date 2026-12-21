import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';

import type { RunListRow } from '@farmslot/protocol';

import { installMinimalDom } from '../../../components/minimal-dom.fixtures';

import { type PanPoint, recognizePan, straightDrag } from './swipe-pan.fixtures';
import { createOpenSwipeRowTracker, type SwipeGestureOffsets } from './swipe-to-archive-model';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  accessibilityLabel?: string;
  disabled?: boolean;
  accessibilityElementsHidden?: boolean;
  takesTouch?: TakesTouch;
  style?: unknown;
  onPress?: () => void;
}
interface PanEvent {
  absoluteX: number;
  translationX: number;
  velocityX: number;
}

type TakesTouch = (move: { dx: number; dy: number }) => boolean;
interface ResponderConfig {
  onMoveShouldSetPanResponderCapture: (event: null, move: Parameters<TakesTouch>[0]) => boolean;
  onShouldBlockNativeResponder: () => boolean;
}

/** Mounted pressables by test id, or by label when they have none. */
const pressables = new Map<string, PrimitiveProps & { hidden: boolean }>();
const HiddenFromScreenReader = React.createContext(false);
/** The move handler of the closest ancestor view that has one. */
const AncestorTakesTouch = React.createContext<TakesTouch>(() => false);
const box = ({ children }: PrimitiveProps) => React.createElement('div', {}, children);
const nothing = () => null;

function Pressable(props: PrimitiveProps) {
  const id = props.testID ?? props.accessibilityLabel ?? '';
  const hidden = React.useContext(HiddenFromScreenReader);
  const takesTouch = React.useContext(AncestorTakesTouch);
  React.useEffect(() => {
    pressables.set(id, { ...props, hidden, takesTouch });
    return () => void pressables.delete(id);
  });
  return box(props);
}

function View({ accessibilityElementsHidden, takesTouch, children }: PrimitiveProps) {
  const inherited = React.useContext(AncestorTakesTouch);
  const hidden = React.useContext(HiddenFromScreenReader) || Boolean(accessibilityElementsHidden);
  return React.createElement(
    'div',
    {},
    React.createElement(
      AncestorTakesTouch.Provider,
      { value: takesTouch ?? inherited },
      React.createElement(HiddenFromScreenReader.Provider, { value: hidden }, children),
    ),
  );
}

class FakePan {
  offsets: Partial<SwipeGestureOffsets> = {};
  begin = (_event: PanEvent) => {};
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
  onBegin(callback: FakePan['begin']) {
    this.begin = callback;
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

let responder: ResponderConfig | null = null;
/** Calls from the UI thread to JS that wait here while `holdUiCalls` is set. */
const heldUiCalls: Array<() => void> = [];
let holdUiCalls = false;
let pan: FakePan | null = null;
let offsetOf: () => number = () => 0;
const routes: unknown[] = [];
let haptics = 0;

mock.module('react-native', {
  namedExports: {
    PanResponder: {
      create: (config: ResponderConfig) => {
        responder = config;
        const takesTouch: TakesTouch = (move) =>
          config.onMoveShouldSetPanResponderCapture(null, move);
        return { panHandlers: { takesTouch } };
      },
    },
    Pressable,
    StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {}, hairlineWidth: 1 },
    Text: box,
    View,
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
    runOnJS:
      <Args extends unknown[]>(callback: (...args: Args) => void) =>
      (...args: Args) => {
        if (holdUiCalls) heldUiCalls.push(() => callback(...args));
        else callback(...args);
      },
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

const runRow = (id: string): RunListRow => ({
  id,
  familyId: id,
  parentRunId: null,
  lane: 'production',
  project: 'demo',
  ticketOrPr: `T-${id}`,
  flowType: 'dev',
  status: 'done',
  slotId: null,
  branch: null,
  taskFile: null,
  steps: [],
  decisions: [],
  metrics: { nudgeCount: 0, runner: null, model: null },
  createdAt: '2026-12-06T12:00:00Z',
  updatedAt: '2026-12-06T12:00:00Z',
});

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
    isHidden: (id: string) => pressables.get(id)?.hidden,
    press: (id: string, move = { dx: 0, dy: 0 }) =>
      act(async () => {
        const target = pressables.get(id);
        assert.ok(target, `${id} is on screen`);
        // React Native ends a press when a parent takes the touch during a move.
        if (!target.takesTouch?.(move)) target.onPress?.();
      }),
    drag: async (path: PanPoint[], velocityX = 0, whileDown?: () => Promise<void>) => {
      const downX = 300;
      let last = { absoluteX: downX, translationX: 0, velocityX };
      await act(async () => pan!.begin(last));
      await whileDown?.();
      // A re-render swaps the callbacks under a touch that is already down.
      await act(async () => {
        const gesture = pan!;
        const result = recognizePan(gesture.offsets, path);
        if (result.state === 'active') {
          gesture.start();
          for (const { translationX, travelX } of result.moves) {
            last = { absoluteX: downX + travelX, translationX, velocityX };
            gesture.update(last);
          }
        }
        gesture.finalize(last, result.state === 'active');
      });
    },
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
  await card.press('companion-run-a', { dx: -30, dy: 2 });
  await card.press('companion-run-archive-a', { dx: -30, dy: 2 });
  assert.deepEqual(routes, []);
  assert.deepEqual(card.archived, []);
  assert.equal(responder?.onShouldBlockNativeResponder(), false, 'the list can still scroll');
  await card.press('companion-run-a');
  assert.equal(routes.length, 1);
});

test('a deliberate left swipe opens; a tap on the card only closes it', async (t) => {
  const card = await mountCard(t);
  await card.drag(SWIPE_OPEN);
  assert.equal(card.offset(), -84);
  assert.equal(card.isOpen(), true);
  assert.equal(haptics, 1);
  // Screen readers reach the revealed action and the close button, not the covered card.
  assert.equal(card.isHidden('companion-run-a'), true);
  assert.equal(card.isHidden('Archive run T-a'), false);
  assert.equal(card.isHidden('companion-run-swipe-close-a'), false);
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

test('a late answer about the previous run leaves the reused card closed', async (t) => {
  const card = await mountCard(t);
  holdUiCalls = true;
  await card.drag(SWIPE_OPEN);
  await card.show('b');
  // Back to the first run: the same id, but no longer the card that was swiped.
  await card.show('a');
  holdUiCalls = false;
  assert.equal(heldUiCalls.length, 2);
  await act(async () => heldUiCalls.splice(0).forEach((call) => call()));
  assert.equal(card.isOpen(), false);
  assert.equal(card.offset(), 0);
  assert.equal(haptics, 0);
});

test('a touch that went down on the previous run cannot swipe the next one', async (t) => {
  const card = await mountCard(t);
  await card.drag(SWIPE_OPEN, 0, () => card.show('b'));
  assert.equal(card.offset(), 0);
  assert.equal(card.isOpen('b'), false);
  await card.drag(SWIPE_OPEN);
  assert.equal(card.isOpen('b'), true);
});

test('a scroll that closes the row wins over its late open answer', async (t) => {
  const card = await mountCard(t);
  holdUiCalls = true;
  await card.drag(SWIPE_OPEN);
  holdUiCalls = false;
  const [claim, settled] = heldUiCalls.splice(0);
  await act(async () => {
    claim!();
    card.openRows.closeOpenRow();
    settled!();
  });
  assert.equal(card.isOpen(), false);
  assert.equal(card.offset(), 0);
});
