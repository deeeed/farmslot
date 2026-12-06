import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  addCustomQuickAsk,
  DEFAULT_QUICK_ASK_PRESETS,
  defaultQuickAskConfig,
  deleteCustomQuickAsk,
  formatTerminalQuickAskPrompt,
  hasQuickAskCustomizations,
  isQuickAskContext,
  listAllQuickAskPresets,
  QUICK_ASK_CONTEXTS,
  type QuickAskContext,
  resetQuickAskConfig,
  resolveQuickAsksForContext,
  restoreBuiltInQuickAsk,
  sanitizeQuickAskConfig,
  toggleBuiltInQuickAskHidden,
  updateQuickAskPreset,
} from '../src/quick-asks.js';

test('DEFAULT_QUICK_ASK_PRESETS covers every non-global QuickAskContext with unique ids', () => {
  const seen = new Set<string>();
  for (const preset of DEFAULT_QUICK_ASK_PRESETS) {
    assert.ok(preset.id.length > 0);
    assert.ok(!seen.has(preset.id), `duplicate built-in id: ${preset.id}`);
    seen.add(preset.id);
    assert.ok(preset.label.trim().length > 0);
    assert.ok(preset.prompt.trim().length > 0);
    assert.ok(preset.contexts.length > 0);
    assert.equal(preset.builtIn, true);
  }

  for (const ctx of QUICK_ASK_CONTEXTS) {
    assert.equal(isQuickAskContext(ctx), true);
    if (ctx === 'global') continue;
    const resolved = resolveQuickAsksForContext(ctx);
    assert.ok(resolved.length >= 2, `expected >= 2 default quick asks for context ${ctx}`);
  }
  assert.equal(isQuickAskContext('invalid'), false);
  assert.equal(isQuickAskContext(42), false);
});

test('sanitizeQuickAskConfig drops malformed values, unknown built-in ids, and collisions', () => {
  assert.deepEqual(sanitizeQuickAskConfig(null), defaultQuickAskConfig());
  assert.deepEqual(sanitizeQuickAskConfig([]), defaultQuickAskConfig());

  const sanitized = sanitizeQuickAskConfig({
    hiddenBuiltInIds: ['copilot-blocked', 'copilot-blocked', 'unknown-id', 123],
    editedBuiltIns: {
      'copilot-blocked': { label: '  Blocked now? ', prompt: ' Show blockers ' },
      'unknown-id': { label: 'Nope', prompt: 'Nope' },
      'terminal-status': { label: '   ', prompt: 'Missing label' },
      'drops-explain': {
        label: 'Explain this drop',
        prompt: 'Explain the current shared drop or live board and what it shows.',
      },
    },
    customPresets: [
      {
        id: 'copilot-blocked',
        label: 'Collision',
        prompt: 'Should be skipped because it collides with built-in id',
        contexts: ['copilot'],
      },
      {
        id: 'My Custom Ask!',
        label: '  Release readiness  ',
        prompt: '  Check release readiness across branches.  ',
        contexts: ['copilot', 'copilot', 'bad-context', 'global'],
      },
      {
        id: 'my-custom-ask',
        label: 'Duplicate id',
        prompt: 'Should be deduplicated',
        contexts: ['session'],
      },
      {
        id: 'empty-contexts',
        label: 'No contexts',
        prompt: 'Should be skipped',
        contexts: ['invalid'],
      },
    ],
  });

  assert.deepEqual(sanitized.hiddenBuiltInIds, ['copilot-blocked']);
  assert.deepEqual(sanitized.editedBuiltIns, {
    'copilot-blocked': { label: 'Blocked now?', prompt: 'Show blockers' },
  });
  assert.deepEqual(sanitized.customPresets, [
    {
      id: 'my-custom-ask',
      label: 'Release readiness',
      prompt: 'Check release readiness across branches.',
      contexts: ['copilot', 'global'],
      builtIn: false,
    },
  ]);
});

test('resolveQuickAsksForContext applies edits, excludes hidden built-ins, includes global, and honors limit', () => {
  let config = defaultQuickAskConfig();
  config = toggleBuiltInQuickAskHidden(config, 'session-blocking', true);
  config = updateQuickAskPreset(config, 'session-verify', {
    label: 'Run full test suite',
    prompt: 'Run typecheck, lint, and full unit tests.',
  });
  config = addCustomQuickAsk(config, {
    label: 'Check git status',
    prompt: 'Show git status and branch divergence.',
    contexts: ['session'],
  });
  config = addCustomQuickAsk(config, {
    label: 'Global ping',
    prompt: 'Give a one-line status update.',
    contexts: ['global'],
  });

  const sessionAsks = resolveQuickAsksForContext('session', config);
  assert.equal(
    sessionAsks.some((item) => item.id === 'session-blocking'),
    false,
  );
  const editedVerify = sessionAsks.find((item) => item.id === 'session-verify');
  assert.equal(editedVerify?.label, 'Run full test suite');
  assert.equal(editedVerify?.prompt, 'Run typecheck, lint, and full unit tests.');
  assert.equal(editedVerify?.builtIn, true);
  assert.equal(sessionAsks[sessionAsks.length - 1]?.label, 'Global ping');
  assert.equal(sessionAsks[sessionAsks.length - 1]?.builtIn, false);

  const withoutGlobal = resolveQuickAsksForContext('session', config, { includeGlobal: false });
  assert.equal(
    withoutGlobal.some((item) => item.label === 'Global ping'),
    false,
  );

  const limited = resolveQuickAsksForContext('session', config, { limit: 2 });
  assert.equal(limited.length, 2);
});

test('listAllQuickAskPresets reports hidden and edited state and mutators round-trip cleanly', () => {
  let config = defaultQuickAskConfig();
  assert.equal(hasQuickAskCustomizations(config), false);

  config = addCustomQuickAsk(config, {
    label: 'Deploy check',
    prompt: 'Check deployment readiness.',
    contexts: ['copilot', 'terminal'],
  });
  assert.equal(hasQuickAskCustomizations(config), true);
  const customId = config.customPresets[0]?.id;
  assert.ok(customId);

  // Duplicate label generates suffixed unique id
  config = addCustomQuickAsk(config, {
    label: 'Deploy check',
    prompt: 'Second deploy check.',
    contexts: ['session'],
  });
  assert.equal(config.customPresets.length, 2);
  assert.notEqual(config.customPresets[0]?.id, config.customPresets[1]?.id);

  // Updating a custom preset updates label, prompt, and contexts
  config = updateQuickAskPreset(config, customId, {
    label: 'Release check',
    prompt: 'Check release gates.',
    contexts: ['pr'],
  });
  const listed = listAllQuickAskPresets(config);
  const updatedCustom = listed.find((item) => item.id === customId);
  assert.equal(updatedCustom?.label, 'Release check');
  assert.deepEqual(updatedCustom?.contexts, ['pr']);
  assert.equal(updatedCustom?.builtIn, false);

  // Hiding and un-hiding a built-in toggles cleanly
  config = toggleBuiltInQuickAskHidden(config, 'terminal-error');
  assert.equal(
    listAllQuickAskPresets(config).find((item) => item.id === 'terminal-error')?.hidden,
    true,
  );
  config = toggleBuiltInQuickAskHidden(config, 'terminal-error');
  assert.equal(
    listAllQuickAskPresets(config).find((item) => item.id === 'terminal-error')?.hidden,
    false,
  );

  // Editing built-in back to original removes the override entry
  const original = DEFAULT_QUICK_ASK_PRESETS.find((item) => item.id === 'run-status');
  assert.ok(original);
  config = updateQuickAskPreset(config, 'run-status', {
    label: 'Custom run status',
    prompt: 'Custom prompt',
    contexts: ['run', 'copilot'] as QuickAskContext[],
  });
  assert.equal(
    listAllQuickAskPresets(config).find((item) => item.id === 'run-status')?.edited,
    true,
  );
  config = updateQuickAskPreset(config, 'run-status', {
    label: original.label,
    prompt: original.prompt,
    contexts: original.contexts,
  });
  assert.equal(
    listAllQuickAskPresets(config).find((item) => item.id === 'run-status')?.edited,
    false,
  );

  // Deleting custom removes only that item
  config = deleteCustomQuickAsk(config, customId);
  assert.equal(config.customPresets.length, 1);

  // Reset returns clean defaults
  const reset = resetQuickAskConfig();
  assert.equal(hasQuickAskCustomizations(reset), false);
  assert.deepEqual(reset, defaultQuickAskConfig());
});

test('label whitespace collapses, terminal prompts collapse newlines, and restoreBuiltInQuickAsk reverts a single built-in', () => {
  let config = addCustomQuickAsk(defaultQuickAskConfig(), {
    label: 'Line 1\n  Line\t2  ',
    prompt: 'First line\n\nSecond line\r\nThird line',
    contexts: ['terminal'],
  });
  assert.equal(config.customPresets[0]?.label, 'Line 1 Line 2');
  assert.equal(
    formatTerminalQuickAskPrompt(config.customPresets[0]?.prompt ?? ''),
    'First line Second line Third line',
  );

  config = updateQuickAskPreset(config, 'terminal-status', {
    label: 'Short status',
    prompt: 'Give a 1-line status.',
  });
  assert.equal(
    listAllQuickAskPresets(config).find((item) => item.id === 'terminal-status')?.edited,
    true,
  );
  config = restoreBuiltInQuickAsk(config, 'terminal-status');
  const restored = listAllQuickAskPresets(config).find((item) => item.id === 'terminal-status');
  assert.equal(restored?.edited, false);
  assert.equal(restored?.label, 'Summarize status');
});
