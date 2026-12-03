import assert from 'node:assert/strict';
import test from 'node:test';

import { MAX_COPILOT_MEMORY_BYTES, MAX_COPILOT_SOUL_BYTES, Methods } from '@farmslot/protocol';

import {
  copilotMemoryBudgetPercent,
  copilotMemoryBudgetTone,
  copilotMemoryQuery,
  copilotSoulQuery,
  utf8ByteLength,
  validateCopilotMemoryDraft,
  validateCopilotSoulDraft,
} from './chat-panel-runtime-model.js';

test('copilotSoulQuery only activates when the Soul modal is open', () => {
  assert.equal(copilotSoulQuery(false), undefined);
  assert.equal(copilotSoulQuery(true)?.method, Methods.COPILOT_SOUL_GET);
});

test('copilotMemoryQuery only activates when the Soul/Memory modal is open', () => {
  assert.equal(copilotMemoryQuery(false), undefined);
  assert.equal(copilotMemoryQuery(true)?.method, Methods.COPILOT_MEMORY_GET);
});

test('validateCopilotSoulDraft rejects empty drafts and multi-byte payloads above 16 KB', () => {
  assert.match(validateCopilotSoulDraft('   \n\t ') ?? '', /cannot be empty/);
  assert.equal(validateCopilotSoulDraft('# Soul\n- Be direct.'), null);

  const multibyte = 'é'.repeat(MAX_COPILOT_SOUL_BYTES / 2 + 1);
  assert.ok(utf8ByteLength(multibyte) > MAX_COPILOT_SOUL_BYTES);
  assert.match(validateCopilotSoulDraft(multibyte) ?? '', /exceeds the 16 KB limit/);
});

test('validateCopilotMemoryDraft allows clearing to empty and rejects multi-byte payloads above 16 KB', () => {
  assert.equal(validateCopilotMemoryDraft(''), null);
  assert.equal(validateCopilotMemoryDraft('## Preferences\n- Keep answers concise.\n'), null);

  const exact = 'a'.repeat(MAX_COPILOT_MEMORY_BYTES);
  assert.equal(validateCopilotMemoryDraft(exact), null);

  const multibyte = 'é'.repeat(MAX_COPILOT_MEMORY_BYTES / 2 + 1);
  assert.ok(utf8ByteLength(multibyte) > MAX_COPILOT_MEMORY_BYTES);
  assert.match(validateCopilotMemoryDraft(multibyte) ?? '', /exceeds the 16 KB limit/);
});

test('copilotMemoryBudgetPercent and copilotMemoryBudgetTone track normal, warning, and over-cap states', () => {
  assert.equal(copilotMemoryBudgetPercent(0), 0);
  assert.equal(copilotMemoryBudgetPercent(MAX_COPILOT_MEMORY_BYTES / 2), 50);
  assert.equal(copilotMemoryBudgetPercent(MAX_COPILOT_MEMORY_BYTES + 500), 100);

  assert.equal(copilotMemoryBudgetTone(0), 'normal');
  assert.equal(copilotMemoryBudgetTone(2048), 'normal');
  assert.equal(copilotMemoryBudgetTone(Math.floor(MAX_COPILOT_MEMORY_BYTES * 0.9)), 'warning');
  assert.equal(copilotMemoryBudgetTone(MAX_COPILOT_MEMORY_BYTES), 'warning');
  assert.equal(copilotMemoryBudgetTone(MAX_COPILOT_MEMORY_BYTES + 1), 'over');
});
