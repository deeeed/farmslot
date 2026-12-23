import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildOpeningPromptFromEvent,
  extractOpeningPromptFromEvents,
  formatOpeningPromptPreview,
  formatOpeningPromptTimestamp,
  hasNativeSessionInstructions,
  NATIVE_INSTRUCTION_SOURCES_MAX_COUNT,
  NATIVE_OPENING_PROMPT_MAX_BYTES,
  NATIVE_SYSTEM_PROMPT_MAX_BYTES,
  type NativeSessionEvent,
  normalizeNativeSessionInstructions,
  shouldShowOpeningPromptBanner,
  truncateUtf8Text,
} from '../src/index.js';

function makeEvent(
  sequence: number,
  type: NativeSessionEvent['type'],
  overrides: Partial<NativeSessionEvent> = {},
): NativeSessionEvent {
  return {
    sessionId: 'session-1',
    generation: 'gen-1',
    sequence,
    at: '2026-12-07T00:00:00Z',
    type,
    ...overrides,
  };
}

test('extractOpeningPromptFromEvents returns earliest command.submitted or command.accepted with non-empty text', () => {
  const events: NativeSessionEvent[] = [
    makeEvent(1, 'session.started'),
    makeEvent(2, 'command.submitted', { commandId: 'cmd-empty', text: '   ' }),
    makeEvent(3, 'command.submitted', { commandId: 'cmd-1', text: 'Investigate the slow query' }),
    makeEvent(4, 'command.accepted', { commandId: 'cmd-1', text: 'Investigate the slow query' }),
    makeEvent(5, 'command.submitted', { commandId: 'cmd-2', text: 'Follow up question' }),
  ];

  const prompt = extractOpeningPromptFromEvents(events);
  assert.deepEqual(prompt, {
    commandId: 'cmd-1',
    sequence: 3,
    text: 'Investigate the slow query',
    at: '2026-12-07T00:00:00Z',
  });

  const acceptedOnly = extractOpeningPromptFromEvents([
    makeEvent(1, 'session.started'),
    makeEvent(2, 'command.accepted', { commandId: 'cmd-a', text: 'Accepted start prompt' }),
  ]);
  assert.deepEqual(acceptedOnly, {
    commandId: 'cmd-a',
    sequence: 2,
    text: 'Accepted start prompt',
    at: '2026-12-07T00:00:00Z',
  });

  assert.equal(extractOpeningPromptFromEvents([makeEvent(1, 'session.started')]), undefined);
});

test('extractOpeningPromptFromEvents bounds text by UTF-8 bytes and optional maxChars without splitting Unicode', () => {
  const bigPrompt = '🚀'.repeat(5000); // 20,000 UTF-8 bytes (> 16 KiB)
  const bounded = buildOpeningPromptFromEvent(
    makeEvent(2, 'command.submitted', { commandId: 'cmd-big', text: bigPrompt }),
  );
  assert.ok(bounded);
  assert.equal(bounded.truncated, true);
  assert.ok(new TextEncoder().encode(bounded.text).byteLength <= NATIVE_OPENING_PROMPT_MAX_BYTES);
  assert.equal(bounded.text.includes('\uFFFD'), false);

  const charBounded = extractOpeningPromptFromEvents(
    [makeEvent(2, 'command.submitted', { commandId: 'cmd-c', text: 'abcdef' })],
    4,
  );
  assert.equal(charBounded?.text, 'abcd');
  assert.equal(charBounded?.truncated, true);

  assert.deepEqual(truncateUtf8Text('hello', 10), { text: 'hello', truncated: false });
});

test('shouldShowOpeningPromptBanner hides when opening prompt is already visible and shows when evicted', () => {
  const openingPrompt = {
    commandId: 'cmd-1',
    sequence: 2,
    text: 'Original opening prompt',
    at: '2026-12-07T00:00:00Z',
  };

  assert.equal(
    shouldShowOpeningPromptBanner({
      openingPrompt,
      events: [
        makeEvent(1, 'session.started'),
        makeEvent(2, 'command.submitted', { commandId: 'cmd-1', text: 'Original opening prompt' }),
        makeEvent(3, 'text.delta', { commandId: 'cmd-1', text: 'Working on it' }),
      ],
      historyBefore: 0,
    }),
    false,
  );

  assert.equal(
    shouldShowOpeningPromptBanner({
      openingPrompt,
      events: [
        makeEvent(405, 'tool.started', { commandId: 'cmd-1' }),
        makeEvent(406, 'text.delta', { commandId: 'cmd-1', text: 'Done!' }),
      ],
      historyBefore: 404,
    }),
    true,
  );

  assert.equal(
    shouldShowOpeningPromptBanner({
      openingPrompt: undefined,
      events: [makeEvent(405, 'text.delta', { text: 'Done!' })],
      historyBefore: 404,
    }),
    false,
  );
});

test('formatOpeningPromptPreview collapses whitespace and truncates cleanly', () => {
  assert.equal(
    formatOpeningPromptPreview('  Line one\n\n  Line two\tthree  '),
    'Line one Line two three',
  );
  const preview = formatOpeningPromptPreview('a'.repeat(50), 20);
  assert.equal(preview.length, 20);
  assert.ok(preview.endsWith('…'));
  assert.equal(formatOpeningPromptPreview('   '), '');
});

test('formatOpeningPromptTimestamp handles valid and invalid timestamps safely', () => {
  assert.equal(formatOpeningPromptTimestamp(undefined), undefined);
  assert.equal(formatOpeningPromptTimestamp('not-a-date'), undefined);
  const formatted = formatOpeningPromptTimestamp('2026-12-07T14:30:00Z');
  assert.ok(formatted && formatted.length > 0);
});

test('normalizeNativeSessionInstructions bounds systemPrompt and deduplicates/caps sources', () => {
  assert.equal(normalizeNativeSessionInstructions(undefined), undefined);
  assert.equal(
    normalizeNativeSessionInstructions({ systemPrompt: '   ', sources: ['  '] }),
    undefined,
  );
  assert.equal(hasNativeSessionInstructions(undefined), false);

  const manySources = Array.from({ length: 12 }, (_, idx) => `FILE_${idx}.md`);
  const normalized = normalizeNativeSessionInstructions({
    systemPrompt: 'x'.repeat(NATIVE_SYSTEM_PROMPT_MAX_BYTES + 100),
    sources: ['AGENTS.md', 'CLAUDE.md', 'AGENTS.md', ...manySources],
    sourceTargets: { 'AGENTS.md': 'CLAUDE.md', 'FILE_11.md': 'dropped.md', 'CLAUDE.md': '' },
  });
  assert.ok(normalized);
  assert.equal(hasNativeSessionInstructions(normalized), true);
  assert.equal(normalized.truncated, true);
  assert.equal(normalized.sources?.length, NATIVE_INSTRUCTION_SOURCES_MAX_COUNT);
  assert.deepEqual(normalized.sources?.slice(0, 2), ['AGENTS.md', 'CLAUDE.md']);
  assert.deepEqual(normalized.sourceTargets, { 'AGENTS.md': 'CLAUDE.md' });
  assert.ok(
    new TextEncoder().encode(normalized.systemPrompt ?? '').byteLength <=
      NATIVE_SYSTEM_PROMPT_MAX_BYTES,
  );
});
