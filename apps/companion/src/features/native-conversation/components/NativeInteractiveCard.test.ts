import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type {
  InteractiveChoiceCard,
  InteractiveDispatchCard,
  InteractiveNavigateCard,
} from '@farmslot/protocol';
import { createReviewDispatchCatalog } from '@farmslot/review-dispatch';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  value?: string;
  placeholder?: string;
}

function primitive(tag: string) {
  return ({ children, testID, value, placeholder }: PrimitiveProps) =>
    React.createElement(
      tag,
      {
        'data-testid': testID,
        ...(value !== undefined ? { defaultValue: value } : {}),
        ...(placeholder !== undefined ? { placeholder } : {}),
      },
      children,
    );
}

mock.module('react-native', {
  namedExports: {
    Pressable: primitive('button'),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: primitive('span'),
    TextInput: primitive('input'),
    View: primitive('div'),
  },
});
mock.module('../../review-dispatch/ReviewDispatchPicker', {
  namedExports: {
    ReviewDispatchPicker: ({
      model,
      testID,
    }: {
      model: { selection?: { runner?: string; model?: string | null; effort?: string | null } };
      testID?: string;
    }) =>
      React.createElement(
        'div',
        { 'data-testid': testID ?? 'mock-dispatch-picker' },
        `${model.selection?.runner ?? ''}/${model.selection?.model ?? ''}/${model.selection?.effort ?? ''}`,
      ),
  },
});

async function loadNativeInteractiveCard() {
  const { NativeInteractiveCard } = await import('./NativeInteractiveCard');
  return NativeInteractiveCard;
}

test('renders open choice card with options, recommended pill, custom input, and dismiss button', async () => {
  const NativeInteractiveCard = await loadNativeInteractiveCard();
  const card: InteractiveChoiceCard = {
    kind: 'choice',
    title: 'Choose deploy track',
    detail: 'Pick one option before continuing.',
    submitLabel: 'Confirm track',
    questions: [
      {
        id: 'track',
        prompt: 'Track',
        options: [
          {
            label: 'Canary',
            description: 'Validate on macpro first',
            recommended: true,
            badge: 'Safe',
          },
          { label: 'Fleet', description: 'Roll out everywhere' },
        ],
      },
    ],
  };

  const markup = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '1:0',
      disabled: false,
    }),
  );

  assert.match(markup, /companion-interactive-card-1:0/);
  assert.match(markup, /Choose deploy track/);
  assert.match(markup, /Canary/);
  assert.match(markup, /Recommended/);
  assert.match(markup, /Safe/);
  assert.match(markup, /Confirm track/);
  assert.match(markup, /Dismiss/);
  assert.match(markup, /companion-interactive-custom-1:0-0/);
});

test('renders dispatch card pre-seeded with project, task, flow, and runner/model/effort picker', async () => {
  const NativeInteractiveCard = await loadNativeInteractiveCard();
  const card: InteractiveDispatchCard = {
    kind: 'dispatch',
    title: 'Dispatch PR review',
    project: 'farmslot-farm',
    task: 'PR #2658',
    flow: 'review-pr',
    runner: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
  };

  const markup = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '2:0',
      modelCatalog: createReviewDispatchCatalog(),
      discoverModels: false,
    }),
  );

  assert.match(markup, /Dispatch PR review/);
  assert.match(markup, /farmslot-farm/);
  assert.match(markup, /PR #2658/);
  assert.match(markup, /codex\/gpt-5\.4\/high/);
  assert.match(markup, /Confirm in chat/);
  assert.match(markup, /Dismiss/);
});

test('renders compact queued, submitted, dismissed, and replaced lifecycle receipts', async () => {
  const NativeInteractiveCard = await loadNativeInteractiveCard();
  const card: InteractiveChoiceCard = {
    kind: 'choice',
    title: 'Choose mode',
    questions: [{ id: 'm', prompt: 'Mode', options: [{ label: 'Fast' }] }],
  };

  const queued = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '2b:0',
      receipt: { phase: 'queued', commandId: 'cmd-q', summary: 'Fast' },
    }),
  );
  assert.match(queued, /companion-interactive-card-queued-2b:0/);
  assert.match(queued, /QUEUED/);
  assert.match(queued, /Fast/);

  const submitted = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '3:0',
      receipt: { phase: 'submitted', summary: 'Fast' },
    }),
  );
  assert.match(submitted, /companion-interactive-card-submitted-3:0/);
  assert.match(submitted, /SENT/);
  assert.match(submitted, /Fast/);

  const dismissed = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '4:0',
      receipt: { phase: 'dismissed' },
    }),
  );
  assert.match(dismissed, /companion-interactive-card-dismissed-4:0/);
  assert.match(dismissed, /DISMISSED/);

  const replaced = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '5:0',
      superseded: true,
    }),
  );
  assert.match(replaced, /companion-interactive-card-replaced-5:0/);
  assert.match(replaced, /REPLACED/);
  assert.match(replaced, /Superseded by a newer turn/);
});

test('renders navigate card with typed semantic links resolved for Companion', async () => {
  const NativeInteractiveCard = await loadNativeInteractiveCard();
  const card: InteractiveNavigateCard = {
    kind: 'navigate',
    title: 'Inspect run evidence',
    detail: 'Jump directly into the mobile evidence viewer.',
    links: [
      {
        label: 'Open run evidence',
        description: 'View recorded screenshots',
        target: { view: 'run', runId: 'run-2658', tab: 'evidence' },
      },
      {
        label: 'Open PR board',
        target: { view: 'pr', repo: 'deeeed/farmslot', number: 2658 },
      },
    ],
  };

  const markup = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '6:0',
    }),
  );

  assert.match(markup, /NAVIGATE/);
  assert.match(markup, /Inspect run evidence/);
  assert.match(markup, /Open run evidence/);
  assert.match(markup, /Open PR board/);
  assert.match(markup, /companion-interactive-link-6:0-0/);
  assert.match(markup, /Dismiss/);
});
