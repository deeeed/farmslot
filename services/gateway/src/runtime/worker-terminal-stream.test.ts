import assert from 'node:assert/strict';
import { test } from 'node:test';

import { NodeLinkFailure } from '@farmslot/protocol';

import { MAX_TERMINAL_DIRECT_WRITE_BYTES } from '../fleet/node-link-terminal.js';

import { sendNodeLinkTerminalInput } from './worker-terminal-stream.js';

test('sendNodeLinkTerminalInput routes oversized pastes (>1 KiB, including >64 KiB) straight to buffer-backed fallback', async () => {
  let directCalls = 0;
  let fallbackPayload = '';
  const largePaste = 'A'.repeat(70 * 1024);
  assert.ok(Buffer.byteLength(largePaste, 'utf8') > MAX_TERMINAL_DIRECT_WRITE_BYTES);

  await sendNodeLinkTerminalInput({
    data: largePaste,
    scrollScope: 'test:large-paste',
    writeDirect: async () => {
      directCalls += 1;
      return true;
    },
    sendFallback: async (cleaned) => {
      fallbackPayload = cleaned;
    },
  });

  assert.equal(directCalls, 0);
  assert.equal(fallbackPayload, largePaste);
});

test('sendNodeLinkTerminalInput surfaces uncertain direct-write errors instead of falling back', async () => {
  let fallbackCalls = 0;

  await assert.rejects(
    () =>
      sendNodeLinkTerminalInput({
        data: 'ls\r',
        scrollScope: 'test:uncertain',
        writeDirect: async () => {
          throw new NodeLinkFailure('TERMINAL_WRITE_UNCERTAIN', 'Pipe closed mid-write');
        },
        sendFallback: async () => {
          fallbackCalls += 1;
        },
      }),
    { code: 'TERMINAL_WRITE_UNCERTAIN' },
  );

  assert.equal(fallbackCalls, 0);
});
