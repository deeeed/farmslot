import assert from 'node:assert/strict';
import test from 'node:test';

import { litText } from '../../testing/lit-text.js';

import {
  dispatchSlashCommand,
  matchSlashCommandQuery,
  mergeSlashCommandCatalog,
  NATIVE_SLASH_COMMANDS,
  renderSlashCommandMenu,
  selectSlashCommandItem,
} from './native-slash-commands.js';

test('matchSlashCommandQuery filters supported slash commands at composer start only', () => {
  assert.equal(matchSlashCommandQuery('/').length, NATIVE_SLASH_COMMANDS.length);
  assert.deepEqual(
    matchSlashCommandQuery('/q').map((item) => item.id),
    ['quiet'],
  );
  assert.deepEqual(
    matchSlashCommandQuery('/v').map((item) => item.id),
    ['verbose', 'visual'],
  );
  assert.deepEqual(
    matchSlashCommandQuery('/COMP').map((item) => item.id),
    ['compact'],
  );
  // Once arguments are typed or text does not start with `/`, autocomplete hides.
  assert.deepEqual(matchSlashCommandQuery('/visual architecture diagram'), []);
  assert.deepEqual(matchSlashCommandQuery('hello /quiet'), []);
  assert.deepEqual(matchSlashCommandQuery(''), []);
});

test('dispatchSlashCommand switches display modes locally, transforms /visual and /compact, and passes through unknown paths', () => {
  assert.deepEqual(dispatchSlashCommand('/quiet'), {
    kind: 'set-display-mode',
    mode: 'quiet',
    notice: 'Switched to Quiet mode.',
  });
  assert.deepEqual(dispatchSlashCommand('  /STANDARD  '), {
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
  if (bareVisual.kind === 'update-draft') {
    assert.equal(bareVisual.draft, '/visual ');
  }

  const visualPrompt = dispatchSlashCommand('/visual how gateway routing works');
  assert.equal(visualPrompt.kind, 'send-prompt');
  if (visualPrompt.kind === 'send-prompt') {
    assert.equal(visualPrompt.command, 'visual');
    assert.match(visualPrompt.prompt, /Explain visually/);
    assert.match(visualPrompt.prompt, /how gateway routing works/);
  }

  const compactDefault = dispatchSlashCommand('/compact');
  assert.equal(compactDefault.kind, 'send-prompt');
  if (compactDefault.kind === 'send-prompt') {
    assert.equal(compactDefault.command, 'compact');
    assert.match(compactDefault.prompt, /compact handoff/i);
  }

  const compactFocused = dispatchSlashCommand('/compact auth bug');
  assert.equal(compactFocused.kind, 'send-prompt');
  if (compactFocused.kind === 'send-prompt') {
    assert.match(compactFocused.prompt, /Focus especially on: auth bug/);
  }

  // Display mode commands with trailing prompt text pass through so unsent prompts are never lost.
  assert.deepEqual(dispatchSlashCommand('/quiet\nplease explain the diff'), {
    kind: 'passthrough',
  });
  assert.deepEqual(dispatchSlashCommand('/verbose details please'), { kind: 'passthrough' });

  // Unknown commands and filesystem paths pass through untouched.
  assert.deepEqual(dispatchSlashCommand('/Users/deeeed/dev/farmslot'), { kind: 'passthrough' });
  assert.deepEqual(dispatchSlashCommand('/unknown'), { kind: 'passthrough' });
  assert.deepEqual(dispatchSlashCommand('normal message'), { kind: 'passthrough' });
});

test('selectSlashCommandItem and renderSlashCommandMenu handle all commands cleanly', () => {
  const quietSpec = NATIVE_SLASH_COMMANDS.find((s) => s.id === 'quiet')!;
  const visualSpec = NATIVE_SLASH_COMMANDS.find((s) => s.id === 'visual')!;
  const compactSpec = NATIVE_SLASH_COMMANDS.find((s) => s.id === 'compact')!;

  assert.equal(selectSlashCommandItem(quietSpec).kind, 'set-display-mode');
  assert.equal(selectSlashCommandItem(visualSpec).kind, 'update-draft');
  const compactPick = selectSlashCommandItem(compactSpec);
  assert.equal(compactPick.kind, 'update-draft');
  if (compactPick.kind === 'update-draft') {
    assert.match(compactPick.draft, /compact handoff/i);
  }

  const markup = litText(
    renderSlashCommandMenu({
      matches: NATIVE_SLASH_COMMANDS,
      activeIndex: 1,
      currentMode: 'quiet',
      onSelect: () => {},
    }),
  );
  assert.match(markup, /native-slash-menu/);
  assert.match(markup, /native-slash-item-quiet/);
  assert.match(markup, /Active/);
  assert.match(markup, /\/visual <prompt>/);
});

test('dynamic skills and runner commands render with Skill/Runner badges and native /compact routing', () => {
  const catalog = mergeSlashCommandCatalog(
    [
      { name: 'codex-review', description: 'Run Codex review', source: 'skill' },
      { name: 'review-pr', description: 'Review PR', argumentHint: '<number>', source: 'runner' },
    ],
    { supportsNativeCompaction: true },
  );
  const matches = matchSlashCommandQuery('/review', catalog);
  assert.deepEqual(
    matches.map((item) => item.id),
    ['review-pr', 'codex-review'],
  );
  const markup = litText(
    renderSlashCommandMenu({
      matches,
      activeIndex: 0,
      currentMode: 'standard',
      onSelect: () => {},
    }),
  );
  assert.match(markup, /native-slash-item-codex-review/);
  assert.match(markup, /\/review-pr <number>/);
  assert.match(markup, /Skill/);
  assert.match(markup, /Runner/);

  assert.deepEqual(dispatchSlashCommand('/compact auth bug', { supportsNativeCompaction: true }), {
    kind: 'send-prompt',
    command: 'compact',
    prompt: '/compact auth bug',
    native: true,
  });
  const pickedSkill = selectSlashCommandItem(matches[1]!);
  assert.deepEqual(pickedSkill, {
    kind: 'update-draft',
    draft: '/codex-review ',
    notice: 'Inserted /codex-review. Add arguments or send.',
  });
});
