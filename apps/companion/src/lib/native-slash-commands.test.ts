import assert from 'node:assert/strict';
import test from 'node:test';

import {
  dispatchSlashCommand,
  matchSlashCommandQuery,
  NATIVE_SLASH_COMMANDS,
  selectSlashCommandItem,
} from './native-slash-commands';

test('Companion slash command matcher filters composer prefix queries cleanly', () => {
  assert.equal(matchSlashCommandQuery('/').length, NATIVE_SLASH_COMMANDS.length);
  assert.deepEqual(
    matchSlashCommandQuery('/q').map((item) => item.id),
    ['quiet'],
  );
  assert.deepEqual(
    matchSlashCommandQuery('/v').map((item) => item.id),
    ['verbose', 'visual'],
  );
  assert.deepEqual(matchSlashCommandQuery('/visual architecture'), []);
  assert.deepEqual(matchSlashCommandQuery('text /quiet'), []);
});

test('Companion slash command dispatcher handles mode toggles locally and expands /visual and /compact', () => {
  assert.deepEqual(dispatchSlashCommand('/quiet'), {
    kind: 'set-display-mode',
    mode: 'quiet',
    notice: 'Switched to Quiet mode.',
  });
  assert.deepEqual(dispatchSlashCommand('/standard'), {
    kind: 'set-display-mode',
    mode: 'standard',
    notice: 'Switched to Standard mode.',
  });
  assert.deepEqual(dispatchSlashCommand('/verbose'), {
    kind: 'set-display-mode',
    mode: 'verbose',
    notice: 'Switched to Verbose mode.',
  });

  const bareVisual = dispatchSlashCommand('/visual');
  assert.equal(bareVisual.kind, 'update-draft');

  const visualPrompt = dispatchSlashCommand('/visual compare sync flows');
  assert.equal(visualPrompt.kind, 'send-prompt');
  if (visualPrompt.kind === 'send-prompt') {
    assert.match(visualPrompt.prompt, /Explain visually/);
    assert.match(visualPrompt.prompt, /compare sync flows/);
  }

  const compactPrompt = dispatchSlashCommand('/compact release blockers');
  assert.equal(compactPrompt.kind, 'send-prompt');
  if (compactPrompt.kind === 'send-prompt') {
    assert.match(compactPrompt.prompt, /compact handoff/i);
    assert.match(compactPrompt.prompt, /Focus especially on: release blockers/);
  }

  assert.deepEqual(dispatchSlashCommand('/quiet\nkeep my prompt'), { kind: 'passthrough' });
  assert.deepEqual(dispatchSlashCommand('/Users/deeeed/project'), { kind: 'passthrough' });
  assert.deepEqual(dispatchSlashCommand('regular chat prompt'), { kind: 'passthrough' });

  const compactSpec = NATIVE_SLASH_COMMANDS.find((item) => item.id === 'compact')!;
  const picked = selectSlashCommandItem(compactSpec);
  assert.equal(picked.kind, 'update-draft');
});
