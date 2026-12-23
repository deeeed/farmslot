import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeSessionEvent } from '@farmslot/protocol';

import { litBinding, litBindings, litText } from '../../testing/lit-text.js';

import {
  nativeSessionOriginStyles,
  renderOpeningPromptCard,
  renderSessionInstructionsDisclosure,
} from './native-session-origin-ui.js';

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

test('renderOpeningPromptCard hides when opening prompt is still visible in active events', () => {
  const result = renderOpeningPromptCard({
    openingPrompt: {
      commandId: 'cmd-1',
      sequence: 2,
      text: 'Start the session',
      at: '2026-12-07T00:00:00Z',
    },
    events: [
      makeEvent(1, 'session.started'),
      makeEvent(2, 'command.submitted', { commandId: 'cmd-1', text: 'Start the session' }),
    ],
    historyBefore: 0,
    expanded: false,
    onToggle() {},
  });
  assert.equal(litText(result), '');
});

test('renderOpeningPromptCard renders collapsed preview and expanded full prompt with truncation action', () => {
  const openingPrompt = {
    commandId: 'cmd-1',
    sequence: 2,
    text: 'Line one\nLine two with full details',
    at: '2026-12-07T12:30:00Z',
    truncated: true,
  };
  const evictedEvents = [makeEvent(405, 'text.delta', { commandId: 'cmd-1', text: 'Reply' })];

  let toggled = false;
  const collapsed = renderOpeningPromptCard({
    openingPrompt,
    events: evictedEvents,
    historyBefore: 404,
    expanded: false,
    onToggle: () => {
      toggled = true;
    },
  });
  const collapsedText = litText(collapsed);
  assert.match(collapsedText, /Started with/);
  assert.match(collapsedText, /Line one Line two with full details/);
  assert.doesNotMatch(collapsedText, /Prompt preview truncated/);
  const toggleHandler = litBinding(collapsed, '@click=');
  assert.equal(typeof toggleHandler, 'function');
  (toggleHandler as () => void)();
  assert.equal(toggled, true);

  let readEarlierCalled = false;
  const expanded = renderOpeningPromptCard({
    openingPrompt,
    events: evictedEvents,
    historyBefore: 404,
    expanded: true,
    onToggle() {},
    onReadEarlier: () => {
      readEarlierCalled = true;
    },
  });
  const expandedText = litText(expanded);
  assert.match(expandedText, /Line one\nLine two with full details/);
  assert.match(expandedText, /Prompt preview truncated at 16 KiB/);
  assert.match(expandedText, /Read earlier journal/);
  assert.equal(readEarlierCalled, false);
});

test('renderSessionInstructionsDisclosure hides when absent and renders sources + system prompt when expanded', () => {
  assert.equal(
    litText(
      renderSessionInstructionsDisclosure({
        instructions: undefined,
        expanded: false,
        canOpen: true,
        onToggle() {},
        onOpen() {},
      }),
    ),
    '',
  );

  const collapsed = renderSessionInstructionsDisclosure({
    instructions: {
      sources: ['AGENTS.md', 'CLAUDE.md'],
      systemPrompt: 'Follow repository guidelines carefully.',
    },
    expanded: false,
    canOpen: true,
    onToggle() {},
    onOpen() {},
  });
  const collapsedText = litText(collapsed);
  assert.match(collapsedText, /Instructions \(2\)/);
  assert.doesNotMatch(collapsedText, /AGENTS\.md/);

  const opened: string[] = [];
  const expanded = renderSessionInstructionsDisclosure({
    instructions: {
      sources: ['AGENTS.md', 'CLAUDE.md'],
      systemPrompt: 'Follow repository guidelines carefully.',
      truncated: true,
    },
    expanded: true,
    canOpen: true,
    onToggle() {},
    onOpen: (source) => opened.push(source),
  });
  const expandedText = litText(expanded);
  assert.match(expandedText, /AGENTS\.md/);
  assert.match(expandedText, /CLAUDE\.md/);
  assert.match(expandedText, /Follow repository guidelines carefully\./);
  assert.match(expandedText, /Instructions metadata truncated\./);
  assert.match(expandedText, /Appended by Farmslot at launch/);
  assert.doesNotMatch(expandedText, /System prompt/);

  const [, ...chips] = litBindings(expanded, '@click=') as Array<() => void>;
  assert.equal(chips.length, 2, 'one button per instruction file');
  for (const open of chips) open();
  assert.deepEqual(opened, ['AGENTS.md', 'CLAUDE.md']);
  assert.deepEqual(litBindings(expanded, '?disabled='), [false, false]);
});

test('instruction chips follow the interactive affordance and take no inline style', () => {
  const { cssText } = nativeSessionOriginStyles;
  assert.match(cssText, /\.session-instructions-chip\s*\{[^}]*cursor: pointer/);
  assert.match(cssText, /\.session-instructions-chip:hover[^{]*\{[^}]*background:/);
  assert.match(cssText, /\.session-instructions-chip:focus-visible\s*\{[^}]*outline:/);
  const locked = renderSessionInstructionsDisclosure({
    instructions: { sources: ['AGENTS.md'] },
    expanded: true,
    canOpen: false,
    onToggle() {},
    onOpen() {},
  });
  assert.deepEqual(litBindings(locked, '?disabled='), [true], 'no file access, no preview');
  assert.doesNotMatch(litText(locked), /style=/);
});

test('sticky opening-prompt banner uses opaque solid background, z-index 4, zero top gap, and drop shadow', () => {
  const cssText = nativeSessionOriginStyles.cssText;
  const stickyBlock = cssText.match(
    /\.opening-prompt-card\[data-expanded='false'\]\s*\{[^}]+\}/,
  )?.[0];
  assert.ok(stickyBlock, 'expected collapsed sticky opening-prompt CSS rule');
  assert.match(stickyBlock, /position:\s*sticky/);
  assert.match(stickyBlock, /top:\s*0;/);
  assert.match(stickyBlock, /z-index:\s*4;/);
  assert.match(stickyBlock, /background:\s*#1a1a2e;/i);
  assert.doesNotMatch(stickyBlock, /background:\s*rgba\(/);
  assert.doesNotMatch(stickyBlock, /backdrop-filter:/);
  assert.match(stickyBlock, /box-shadow:\s*0 4px 12px rgba\(0,\s*0,\s*0,\s*0\.35\)/);

  const cardBlock = cssText.match(/\.opening-prompt-card\s*\{[^}]+\}/)?.[0];
  assert.ok(cardBlock, 'expected base opening-prompt CSS rule');
  assert.match(cardBlock, /margin:\s*calc\(var\(--timeline-pad,\s*12px\) \* -1\)/);
  assert.match(cardBlock, /background:\s*#1a1a2e;/i);
});
