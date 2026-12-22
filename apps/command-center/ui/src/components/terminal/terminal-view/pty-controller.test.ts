import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { Terminal } from '@xterm/xterm';

import { Methods } from '@farmslot/protocol';

import { createHost } from './terminal-view-host.test-support.js';
import type { TerminalViewHost } from './types.js';

const sizes: string[] = [];
let resized: (cols: number) => void = () => undefined;

mock.module('../../../gateway-client.js', {
  namedExports: {
    gateway: {
      connectionState: 'connected',
      request: async (method: string, params: { cols: number; rows: number }) => {
        assert.equal(method, Methods.TERMINAL_RESIZE);
        sizes.push(`${params.cols}x${params.rows}`);
        resized(params.cols);
      },
    },
  },
});
// Loads xterm, which needs a browser. These tests bring their own terminal.
mock.module('../terminal-view-xterm.js', { namedExports: { createTerminalRuntime: () => ({}) } });

const { commitInitialPtySize } = await import('./pty-controller.js');
const { receivePtyOutput } = await import('./pty-output.js');

function attachedHost(cols: number): { host: TerminalViewHost; written: string[] } {
  const written: string[] = [];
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
  return { host, written };
}

beforeEach(() => {
  sizes.length = 0;
  resized = () => undefined;
});

test('a terminal that lost output while attaching has tmux draw the whole screen again', async () => {
  const { host, written } = attachedHost(120);
  receivePtyOutput(host, 'x'.repeat(1024 * 1024 + 1));
  resized = (cols) => receivePtyOutput(host, `drawn at ${cols}`);
  await commitInitialPtySize(host, 1);
  assert.deepEqual(sizes, ['119x40', '120x40']);
  assert.deepEqual(written, ['drawn at 120']);
});

test('a terminal that kept all its output is sized once and shows that output', async () => {
  const { host, written } = attachedHost(120);
  receivePtyOutput(host, 'first screen');
  await commitInitialPtySize(host, 1);
  assert.deepEqual(sizes, ['120x40']);
  assert.deepEqual(written, ['first screen']);
});
