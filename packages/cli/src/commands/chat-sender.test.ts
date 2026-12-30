import assert from 'node:assert/strict';
import test from 'node:test';

import { assertSendTarget } from './chat-sender.js';

test('chat send takes a target or --parent, never both or neither', () => {
  assertSendTarget('lead', { node: 'mini', wait: true, senderTag: false });
  assertSendTarget(undefined, { parent: true, senderTag: true });
  const refused: [string | undefined, Parameters<typeof assertSendTarget>[1], RegExp][] = [
    [undefined, {}, /Name the session/],
    ['lead', { parent: true }, /a target/],
    [undefined, { parent: true, node: 'mini' }, /--node/],
    [undefined, { parent: true, wait: true }, /--wait/],
    [undefined, { parent: true, senderTag: false }, /--no-sender-tag/],
  ];
  for (const [target, options, message] of refused)
    assert.throws(() => assertSendTarget(target, options), message);
});
