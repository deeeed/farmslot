import assert from 'node:assert/strict';
import test from 'node:test';

import { nativeConversationRuntime } from '@farmslot/protocol/client-cache';

import { lazyConversationRuntime } from './conversation-runtime.js';

test('the conversation runtime is absent until loaded, and present as soon as it is', async () => {
  assert.equal(lazyConversationRuntime.current(), undefined);
  assert.equal(await lazyConversationRuntime.load(), nativeConversationRuntime);
  assert.equal(lazyConversationRuntime.current(), nativeConversationRuntime);
});
