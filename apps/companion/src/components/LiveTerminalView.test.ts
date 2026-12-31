import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';

import type { TerminalSurfaceHandle, TerminalSurfaceProps } from '@t3tools/mobile-terminal-native';
import React, { act, type ReactNode, type Ref, useImperativeHandle } from 'react';
import { createRoot } from 'react-dom/client';

import { createTerminalRemoteScrollQueue, sendTerminalScrollRequest } from '../lib/terminal-scroll';

import type { LiveTerminalViewProps } from './LiveTerminalView';
import { installMinimalDom } from './minimal-dom.fixtures';
import type { XtermTerminalViewHandle, XtermTerminalViewProps } from './XtermTerminalView';

const Primitive = ({ children }: { children?: ReactNode }) =>
  React.createElement('div', {}, children);
mock.module('react-native', {
  namedExports: {
    Platform: { OS: 'ios' },
    StyleSheet: { create: (sheet: unknown) => sheet },
    Text: Primitive,
    View: Primitive,
  },
});
let web: { onMessage: (event: { nativeEvent: { data: string } }) => void } | null = null;
const injected: string[] = [];
mock.module('react-native-webview', {
  defaultExport: function WebView(
    props: NonNullable<typeof web> & { ref?: Ref<{ injectJavaScript(code: string): void }> },
  ) {
    web = props;
    useImperativeHandle(props.ref, () => ({ injectJavaScript: (code) => injected.push(code) }));
    return React.createElement('div', {}, 'web terminal');
  },
});
const prefs = { nativeTerminal: false };
mock.module('../store/terminal-prefs', {
  namedExports: {
    useTerminalPrefsStore: (select: (state: typeof prefs) => unknown) => select(prefs),
  },
});

const build = { hasModule: true, rejectWrites: false };
const written: string[] = [];
let surface: TerminalSurfaceProps | null = null;
function Surface(props: TerminalSurfaceProps & { ref?: Ref<TerminalSurfaceHandle> }) {
  surface = props;
  useImperativeHandle(props.ref, () => ({
    writeOutput: async (data: string) => {
      if (build.rejectWrites) throw new Error('surface gone');
      written.push(data);
    },
    readText: async () => written.join(''),
  }));
  return React.createElement('div', {}, 'native terminal');
}
mock.module('@t3tools/mobile-terminal-native', {
  namedExports: {
    terminalSurfaceAvailable: () => build.hasModule,
    terminalSurfaceView: () => Surface,
  },
});
Object.assign(globalThis, { __DEV__: false });

type NativeEventOf<Name extends 'onInput' | 'onPaste' | 'onRemoteScroll' | 'onResize'> = Parameters<
  TerminalSurfaceProps[Name]
>[0]['nativeEvent'];
function emit<Name extends 'onInput' | 'onPaste' | 'onRemoteScroll' | 'onResize'>(
  name: Name,
  nativeEvent: NativeEventOf<Name>,
) {
  assert.ok(surface, 'the native terminal is mounted');
  const handler = surface[name] as (event: { nativeEvent: NativeEventOf<Name> }) => void;
  return act(async () => {
    handler({ nativeEvent });
    await setImmediate();
  });
}

async function mountTerminal(t: test.TestContext, overrides: Partial<LiveTerminalViewProps> = {}) {
  const { LiveTerminalView } = await import('./LiveTerminalView');
  const { container, restore } = installMinimalDom();
  const root = createRoot(container);
  const ref = React.createRef<XtermTerminalViewHandle>();
  const input: string[] = [];
  const sizes: string[] = [];
  const base: XtermTerminalViewProps = {
    initialText: 'first\nsecond',
    onInput: (data) => input.push(data),
    onResize: ({ cols, rows }) => sizes.push(`${cols}x${rows}`),
  };
  const render = (props: Partial<XtermTerminalViewProps> = {}) =>
    act(async () =>
      root.render(React.createElement(LiveTerminalView, { ...base, ...overrides, ...props, ref })),
    );
  t.after(async () => {
    await act(async () => root.unmount());
    restore();
    surface = null;
    written.length = 0;
    Object.assign(prefs, { nativeTerminal: false });
    Object.assign(build, { hasModule: true, rejectWrites: false });
  });
  await render();
  return { text: () => container.textContent ?? '', ref, input, sizes, render };
}

const CLEAR = '\x1b[m\x1b[H\x1b[2J\x1b[3J';

test('the web terminal shows by default', async (t) => {
  assert.equal((await mountTerminal(t)).text(), 'web terminal');
});

test('the web terminal shows when the build has no native one', async (t) => {
  prefs.nativeTerminal = true;
  build.hasModule = false;
  assert.equal((await mountTerminal(t)).text(), 'web terminal');
  assert.equal(surface, null, 'the native view was never looked up');
});

test('output waits for the surface, then resets with CR LF line ends', async (t) => {
  prefs.nativeTerminal = true;
  const terminal = await mountTerminal(t);
  assert.equal(terminal.text(), 'native terminal');
  terminal.ref.current?.write('early');
  assert.deepEqual(written, []);
  await emit('onResize', { cols: 80, rows: 24 });
  await emit('onResize', { cols: 80, rows: 24 });
  assert.equal(written.join(''), `${CLEAR}first\r\nsecondearly`);
  assert.deepEqual(terminal.sizes, ['80x24'], 'the same size is reported once');
  written.length = 0;
  terminal.ref.current?.reset('a\nb');
  assert.deepEqual(written, [`${CLEAR}a\r\nb`]);
});

test('typing and pasting reach the pane only in direct input mode', async (t) => {
  prefs.nativeTerminal = true;
  const terminal = await mountTerminal(t);
  assert.equal(surface?.directInput, false);
  await emit('onInput', { data: 'x' });
  await emit('onPaste', { text: 'x', bracketed: false });
  assert.deepEqual(terminal.input, []);

  await terminal.render({ directInput: true });
  assert.equal(surface?.directInput, true);
  await emit('onInput', { data: 'ls\r' });
  await emit('onPaste', { text: 'a\nb', bracketed: true });
  assert.deepEqual(terminal.input, ['ls\r', '\x1b[200~a\rb\x1b[201~']);

  await terminal.render({ directInput: true, readOnlyReason: 'Offline' });
  assert.equal(surface?.readOnly, true);
  assert.match(terminal.text(), /Offline/);
  await emit('onInput', { data: 'x' });
  assert.equal(terminal.input.length, 2);
});

test('a swipe the terminal cannot serve calls the tmux scroll RPC and sends no input', async (t) => {
  prefs.nativeTerminal = true;
  const requests: [string, Record<string, unknown>][] = [];
  const worker = { nodeId: 'mini', session: 'agent', target: 'agent:0.0' };
  const queue = createTerminalRemoteScrollQueue((event) =>
    sendTerminalScrollRequest(
      {
        request: async <T>(method: string, params: Record<string, unknown>) => {
          requests.push([method, params]);
          return undefined as T;
        },
      },
      { worker },
      event,
    ),
  );
  const onRemoteScroll = queue.enqueue;
  const terminal = await mountTerminal(t, { directInput: true, onRemoteScroll });
  await emit('onRemoteScroll', { rows: -4 });
  await emit('onRemoteScroll', { rows: 2 });
  assert.deepEqual(requests, [
    ['terminal.worker.scroll', { worker, direction: 'up', lines: 4 }],
    ['terminal.worker.scroll', { worker, direction: 'down', lines: 2 }],
  ]);
  assert.deepEqual(terminal.input, []);
  await terminal.render({ onRemoteScroll, readOnlyReason: 'Offline' });
  await emit('onRemoteScroll', { rows: -4 });
  assert.equal(requests.length, 2, 'read-only does not scroll');
});

test('when the native surface fails mid-stream, the web terminal shows the repaint, then newer output', async (t) => {
  prefs.nativeTerminal = true;
  const logged = t.mock.method(console, 'error', () => undefined);
  let repaints = 0;
  const terminal = await mountTerminal(t, {
    onEngineChange: () => {
      repaints++;
    },
  });
  await emit('onResize', { cols: 80, rows: 24 });
  assert.equal(repaints, 0, 'the first engine needs no repaint');
  build.rejectWrites = true;
  await act(async () => {
    terminal.ref.current?.write('lost');
    await setImmediate();
  });
  assert.equal(terminal.text(), 'web terminal');
  assert.equal(repaints, 1);
  terminal.ref.current?.write('repaint');
  terminal.ref.current?.write('last line');
  // Writes are batched for 12 ms.
  await setTimeout(20);
  web?.onMessage({ nativeEvent: { data: '{"type":"ready"}' } });
  const received = injected.join('\n');
  const order = ['"type":"reset"', 'repaint', 'last line'].map((part) =>
    received.lastIndexOf(part),
  );
  assert.ok(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], received);
  assert.equal(logged.mock.callCount(), 1);
});

test('a native surface that cannot start is replaced by the web terminal', async (t) => {
  prefs.nativeTerminal = true;
  t.mock.method(console, 'error', () => undefined);
  const terminal = await mountTerminal(t);
  await act(async () => surface?.onSurfaceFailure());
  assert.equal(terminal.text(), 'web terminal');
});
