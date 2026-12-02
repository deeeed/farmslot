import assert from 'node:assert/strict';
import test from 'node:test';

import { MAX_COPILOT_SOUL_BYTES, Methods } from '@farmslot/protocol';

import {
  copilotSoulQuery,
  utf8ByteLength,
  validateCopilotSoulDraft,
} from './chat-panel-runtime-model.js';

test('copilotSoulQuery only activates when the Soul modal is open', () => {
  assert.equal(copilotSoulQuery(false), undefined);
  assert.equal(copilotSoulQuery(true)?.method, Methods.COPILOT_SOUL_GET);
});

test('validateCopilotSoulDraft rejects empty drafts and multi-byte payloads above 16 KB', () => {
  assert.match(validateCopilotSoulDraft('   \n\t ') ?? '', /cannot be empty/);
  assert.equal(validateCopilotSoulDraft('# Soul\n- Be direct.'), null);

  const multibyte = 'é'.repeat(MAX_COPILOT_SOUL_BYTES / 2 + 1);
  assert.ok(utf8ByteLength(multibyte) > MAX_COPILOT_SOUL_BYTES);
  assert.match(validateCopilotSoulDraft(multibyte) ?? '', /exceeds the 16 KB limit/);
});
