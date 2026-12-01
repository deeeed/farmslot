import assert from 'node:assert/strict';
import test from 'node:test';

import {
  canTerminalScrollLocally,
  createTerminalWheelScrollController,
  type TerminalWheelScrollEvent,
  type TerminalWheelTarget,
  type WheelLikeEvent,
} from './terminal-view-scroll.js';

function makeWheelEvent(
  deltaY: number,
  options: { deltaMode?: number; ctrlKey?: boolean; metaKey?: boolean } = {},
): WheelLikeEvent & { prevented: boolean; stopped: boolean } {
  const event = {
    deltaY,
    deltaMode: options.deltaMode ?? 0,
    ctrlKey: options.ctrlKey ?? false,
    metaKey: options.metaKey ?? false,
    prevented: false,
    stopped: false,
    preventDefault() {
      event.prevented = true;
    },
    stopPropagation() {
      event.stopped = true;
    },
  };
  return event;
}

test('does not interfere with wheel events when inputDelivery is pty (paneDirectedInput=false)', () => {
  const sent: TerminalWheelScrollEvent[] = [];
  const terminal: TerminalWheelTarget = {
    rows: 24,
    buffer: { active: { type: 'alternate', baseY: 0, viewportY: 0 } },
  };
  const controller = createTerminalWheelScrollController({
    isPaneDirectedInput: () => false,
    getTerminal: () => terminal,
    send: async (event) => {
      sent.push(event);
    },
  });

  const wheel = makeWheelEvent(-48);
  assert.equal(controller.handleWheel(wheel), false);
  assert.equal(wheel.prevented, false);
  assert.equal(wheel.stopped, false);
  assert.equal(sent.length, 0);
});

test('allows local xterm scrollback in normal buffer when rows remain, intercepts on alternate screen or baseY=0', () => {
  assert.equal(canTerminalScrollLocally({ type: 'normal', baseY: 100, viewportY: 50 }, -16), true);
  assert.equal(canTerminalScrollLocally({ type: 'normal', baseY: 100, viewportY: 0 }, -16), false);
  assert.equal(canTerminalScrollLocally({ type: 'normal', baseY: 100, viewportY: 100 }, 16), false);
  assert.equal(
    canTerminalScrollLocally({ type: 'alternate', baseY: 100, viewportY: 50 }, -16),
    false,
  );
  assert.equal(canTerminalScrollLocally({ type: 'normal', baseY: 0, viewportY: 0 }, -16), false);
});

test('maps wheel direction accurately and coalesces bursts while a scroll RPC is in flight', async () => {
  const sent: TerminalWheelScrollEvent[] = [];
  const resolvers: Array<() => void> = [];
  const terminal: TerminalWheelTarget = {
    rows: 24,
    buffer: { active: { type: 'alternate', baseY: 0, viewportY: 0 } },
  };
  const controller = createTerminalWheelScrollController({
    isPaneDirectedInput: () => true,
    getTerminal: () => terminal,
    getLineHeight: () => 16,
    send: (event) => {
      sent.push(event);
      return new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
    },
  });

  // Wheel up (deltaY < 0): 48px / 16px = 3 lines up
  const up1 = makeWheelEvent(-48);
  assert.equal(controller.handleWheel(up1), true);
  assert.equal(up1.prevented, true);
  assert.equal(up1.stopped, true);
  assert.deepEqual(sent, [{ direction: 'up', lines: 3 }]);

  // Rapid trackpad events while in-flight coalesce cleanly (including sub-line remainders)
  const up2 = makeWheelEvent(-24); // -1.5 lines => -1, rem -0.5
  const up3 = makeWheelEvent(-24); // -1.5 + -0.5 => -2, rem 0
  const down1 = makeWheelEvent(1, { deltaMode: 1 }); // +1 line
  assert.equal(controller.handleWheel(up2), true);
  assert.equal(controller.handleWheel(up3), true);
  assert.equal(controller.handleWheel(down1), true);
  assert.equal(sent.length, 1);

  resolvers.shift()!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(sent, [
    { direction: 'up', lines: 3 },
    { direction: 'up', lines: 2 },
  ]);

  // Wheel down (deltaY > 0): 2 lines down
  const down2 = makeWheelEvent(2, { deltaMode: 1 });
  assert.equal(controller.handleWheel(down2), true);
  resolvers.shift()!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(sent.at(-1), { direction: 'down', lines: 2 });

  // Ctrl+wheel (browser pinch-zoom) is never intercepted
  const zoom = makeWheelEvent(-32, { ctrlKey: true });
  assert.equal(controller.handleWheel(zoom), false);
  assert.equal(zoom.prevented, false);

  resolvers.shift()!();
  controller.dispose();
});

test('reset drops queued scroll deltas on target change and ignores unsupported errors gracefully', async () => {
  const sent: TerminalWheelScrollEvent[] = [];
  const errors: unknown[] = [];
  let failUnsupported = true;
  const terminal: TerminalWheelTarget = {
    rows: 24,
    buffer: { active: { type: 'alternate', baseY: 0, viewportY: 0 } },
  };
  const controller = createTerminalWheelScrollController({
    isPaneDirectedInput: () => true,
    getTerminal: () => terminal,
    getLineHeight: () => 16,
    send: async (event) => {
      sent.push(event);
      if (failUnsupported) {
        const err = new Error('Unknown method: terminal.worker.scroll') as Error & {
          code?: string;
        };
        err.code = 'UNKNOWN_METHOD';
        throw err;
      }
    },
    onError: (err) => errors.push(err),
  });

  // Unsupported gateway error stops future RPCs without surfacing errors, while still consuming wheel events.
  const ev1 = makeWheelEvent(-32);
  assert.equal(controller.handleWheel(ev1), true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const ev2 = makeWheelEvent(-32);
  assert.equal(controller.handleWheel(ev2), true);
  assert.equal(ev2.prevented, true);
  assert.equal(sent.length, 1);
  assert.equal(errors.length, 0);

  // Reset (e.g. target switch or reconnect) re-enables scroll attempts.
  failUnsupported = false;
  controller.reset();
  const ev3 = makeWheelEvent(-16);
  assert.equal(controller.handleWheel(ev3), true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], { direction: 'up', lines: 1 });
});
