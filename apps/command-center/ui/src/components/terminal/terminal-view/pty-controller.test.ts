import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { Terminal } from '@xterm/xterm';

import { Methods } from '@farmslot/protocol';

import { createHost } from './terminal-view-host.test-support.js';
import type { TerminalViewHost } from './types.js';

const sizes: string[] = [];
let resized: () => void = () => undefined;

mock.module('../../../gateway-client.js', {
  namedExports: {
    gateway: {
      connectionState: 'connected',
      request: async (method: string, params: { cols: number; rows: number }) => {
        assert.equal(method, Methods.TERMINAL_RESIZE);
        sizes.push(`${params.cols}x${params.rows}`);
        resized();
      },
    },
  },
});
// Loads xterm, which needs a browser. These tests bring their own terminal.
mock.module('../terminal-view-xterm.js', { namedExports: { createTerminalRuntime: () => ({}) } });

const { commitInitialPtySize, sendTerminalResize } = await import('./pty-controller.js');
const { toggleSelectMode } = await import('./tmux-controller.js');
const { receivePtyOutput } = await import('./pty-output.js');

const TOO_MUCH = 'x'.repeat(1024 * 1024 + 1);

function attachedHost(cols: number): {
  host: TerminalViewHost;
  written: string[];
  attachedAgain: () => number;
} {
  const written: string[] = [];
  let again = 0;
  const terminal: Pick<Terminal, 'cols' | 'rows' | 'write' | 'scrollToBottom' | 'onWriteParsed'> & {
    buffer: unknown;
  } = {
    cols: 120,
    rows: 40,
    write: (data) => void written.push(String(data)),
    scrollToBottom: () => undefined,
    onWriteParsed: (parsed) => {
      queueMicrotask(parsed);
      return { dispose: () => undefined };
    },
    buffer: { active: { baseY: 0, getLine: () => ({ translateToString: () => 'text' }) } },
  };
  const { host } = createHost({
    _attachAgain: () => void again++,
    _mode: 'pty',
    _subscribeSeq: 1,
    _terminal: terminal as Terminal,
  });
  const { slotId, runId, role, contextId, workerRefJson } = host;
  host._attachment = {
    identity: { slotId, runId, role, contextId, workerRefJson },
    cols,
    rows: 40,
  };
  return { host, written, attachedAgain: () => again };
}

beforeEach(() => {
  sizes.length = 0;
  resized = () => undefined;
});

for (const cols of [120, 80])
  test(`a terminal attached at ${cols} columns attaches again when it lost output`, async () => {
    const before = attachedHost(cols);
    receivePtyOutput(before.host, TOO_MUCH);
    await commitInitialPtySize(before.host, 1);
    // Lost while the size request is on its way.
    const during = attachedHost(cols);
    resized = () => receivePtyOutput(during.host, TOO_MUCH);
    await commitInitialPtySize(during.host, 1);
    for (const { host, written, attachedAgain } of cols === 80 ? [before, during] : [before]) {
      assert.equal(attachedAgain(), 1);
      assert.equal(host._ptyReady, false);
      assert.deepEqual(written, []);
    }
    // The shared PTY only ever gets this viewer's own size.
    assert.deepEqual(sizes, ['120x40', '120x40']);
  });

test('a terminal that kept all its output is sized once and shows that output', async () => {
  const { host, written, attachedAgain } = attachedHost(120);
  receivePtyOutput(host, 'first screen');
  await commitInitialPtySize(host, 1);
  assert.deepEqual(sizes, ['120x40']);
  assert.deepEqual(written, ['first screen']);
  assert.equal(attachedAgain(), 0);
});

test('output for the old size is replaced by the redraw, or kept when the resize fails', async () => {
  const redrawn = attachedHost(80);
  receivePtyOutput(redrawn.host, 'at 80');
  resized = () => receivePtyOutput(redrawn.host, 'at 120');
  await commitInitialPtySize(redrawn.host, 1);
  assert.deepEqual(redrawn.written, ['at 120']);
  const refused = attachedHost(80);
  receivePtyOutput(refused.host, 'at 80');
  resized = () => {
    throw new Error('refused');
  };
  await commitInitialPtySize(refused.host, 1);
  assert.deepEqual(refused.written, ['at 80']);
});

test('a layout change asks for a PTY size only when the size changed or the last ask failed', async () => {
  const { host } = attachedHost(120);
  await commitInitialPtySize(host, 1);
  host._ptyInputBound = true;
  sendTerminalResize(host);
  assert.deepEqual(sizes, ['120x40'], 'the same size is not asked for again');
  const resizeTo = (cols: number) => {
    host._terminal = { ...host._terminal, cols, rows: 40 } as Terminal;
    sendTerminalResize(host);
  };
  resizeTo(100);
  resizeTo(120);
  assert.deepEqual(sizes, ['120x40', '100x40', '120x40']);
  resized = () => {
    throw new Error('refused');
  };
  resizeTo(90);
  await new Promise((resolve) => setImmediate(resolve));
  resized = () => undefined;
  sendTerminalResize(host);
  assert.deepEqual(sizes.slice(3), ['90x40', '90x40'], 'a refused size is asked for again');
});

test('leaving select mode restores the current size, and only of the terminal it shrank', async () => {
  const leaveSelectMode = async (during: (host: TerminalViewHost) => void) => {
    const { host } = attachedHost(120);
    host._terminal = Object.assign(host._terminal!, { focus: () => undefined });
    host._selectMode = true;
    resized = () => {
      resized = () => undefined;
      during(host);
    };
    sizes.length = 0;
    toggleSelectMode(host);
    await new Promise((resolve) => setTimeout(resolve, 80));
    return [...sizes];
  };
  assert.deepEqual(await leaveSelectMode(() => undefined), ['119x40', '120x40']);
  assert.deepEqual(await leaveSelectMode((host) => Object.assign(host._terminal!, { cols: 100 })), [
    '119x40',
    '100x40',
  ]);
  assert.deepEqual(await leaveSelectMode((host) => (host._attachment = { ...host._attachment! })), [
    '119x40',
  ]);
});
