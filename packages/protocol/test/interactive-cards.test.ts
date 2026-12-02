import assert from 'node:assert/strict';
import test from 'node:test';

import {
  deriveInteractiveCardPhase,
  formatChoiceCardReply,
  formatDispatchCardReply,
  hasInteractiveCards,
  type InteractiveCardEnvelope,
  type InteractiveCardKindSpec,
  type InteractiveChoiceCard,
  type InteractiveDispatchCard,
  parseInteractiveCardBlock,
  parseInteractiveCards,
  reconcileQueuedCardReceipt,
  resolveCommandCenterCardTarget,
  resolveCompanionCardTarget,
  resolveSupersededCardEntryKeys,
  validateInteractiveCard,
  validateInteractiveCardTarget,
} from '../src/interactive-cards.js';
import { validViewRoute } from '../src/surfaces/view-links.js';

test('parses valid choice card with mixed markdown before and after', () => {
  const text = [
    'Pick a rollout strategy:',
    '',
    '```farmslot-card',
    JSON.stringify({
      version: 1,
      kind: 'choice',
      id: 'rollout-1',
      title: 'Choose rollout strategy',
      detail: 'Select how we should ship the patch.',
      submitLabel: 'Confirm strategy',
      questions: [
        {
          id: 'strategy',
          prompt: 'Deployment track',
          options: [
            {
              id: 'canary',
              label: 'Canary first',
              description: 'Verify on macpro before fleet rollout',
              badge: 'Safe',
              recommended: true,
            },
            {
              label: 'Direct fleet rollout',
              description: 'Deploy to all machines immediately',
            },
          ],
        },
      ],
    }),
    '```',
    '',
    'Let me know if you want to inspect logs first.',
  ].join('\n');

  assert.equal(hasInteractiveCards(text), true);
  const segments = parseInteractiveCards(text);
  assert.equal(segments.length, 3);
  assert.deepEqual(segments[0], { type: 'markdown', text: 'Pick a rollout strategy:' });
  assert.equal(segments[1]?.type, 'card');
  if (segments[1]?.type === 'card') {
    assert.equal(segments[1].index, 0);
    assert.equal(segments[1].card.kind, 'choice');
    assert.equal(segments[1].card.title, 'Choose rollout strategy');
    assert.equal(segments[1].card.submitLabel, 'Confirm strategy');
    if (segments[1].card.kind === 'choice') {
      assert.equal(segments[1].card.questions.length, 1);
      assert.equal(segments[1].card.questions[0]?.options[0]?.recommended, true);
      assert.equal(segments[1].card.questions[0]?.options[0]?.badge, 'Safe');
    }
  }
  assert.deepEqual(segments[2], {
    type: 'markdown',
    text: 'Let me know if you want to inspect logs first.',
  });
});

test('parses valid dispatch card and multiple cards in order', () => {
  const text = [
    '```farmslot-card',
    JSON.stringify({
      kind: 'dispatch',
      title: 'Dispatch PR review',
      detail: 'Confirm execution settings before running.',
      project: 'farmslot-farm',
      task: 'PR #2650',
      flow: 'review-pr',
      machine: 'macpro',
      slot: 'macpro-ff-1',
      runner: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
      allowDirectDispatch: true,
    }),
    '```',
    '',
    'And optionally pick follow-up checks:',
    '',
    '```farmslot-card',
    JSON.stringify({
      kind: 'choice',
      title: 'Follow-up checks',
      questions: [
        {
          id: 'checks',
          prompt: 'Which checks should run?',
          multiSelect: true,
          allowCustom: false,
          options: [{ label: 'Unit tests' }, { label: 'Live visual proof' }],
        },
      ],
    }),
    '```',
  ].join('\n');

  const segments = parseInteractiveCards(text);
  assert.equal(segments.length, 3);
  assert.equal(segments[0]?.type, 'card');
  if (segments[0]?.type === 'card') {
    assert.equal(segments[0].index, 0);
    assert.equal(segments[0].card.kind, 'dispatch');
    if (segments[0].card.kind === 'dispatch') {
      assert.equal(segments[0].card.project, 'farmslot-farm');
      assert.equal(segments[0].card.task, 'PR #2650');
      assert.equal(segments[0].card.flow, 'review-pr');
      assert.equal(segments[0].card.runner, 'codex');
      assert.equal(segments[0].card.model, 'gpt-5.4');
      assert.equal(segments[0].card.effort, 'high');
    }
  }
  assert.deepEqual(segments[1], {
    type: 'markdown',
    text: 'And optionally pick follow-up checks:',
  });
  assert.equal(segments[2]?.type, 'card');
  if (segments[2]?.type === 'card') {
    assert.equal(segments[2].index, 1);
    assert.equal(segments[2].card.kind, 'choice');
  }
});

test('keeps unclosed streaming farmslot-card fence as plain markdown', () => {
  const streaming = [
    'Preparing options…',
    '',
    '```farmslot-card',
    '{"kind":"choice","title":"Pick one","questions":[{"id":"q1","prompt":"Choose","options":[{"label":"A"}]}]}',
  ].join('\n');

  assert.equal(hasInteractiveCards(streaming), false);
  assert.deepEqual(parseInteractiveCards(streaming), [{ type: 'markdown', text: streaming }]);
});

test('falls back to plain markdown for malformed JSON, unknown kind, or nested examples', () => {
  const malformed = ['Before', '```farmslot-card', '{not valid json', '```', 'After'].join('\n');
  assert.deepEqual(parseInteractiveCards(malformed), [{ type: 'markdown', text: malformed }]);

  const unknownKind = [
    '```farmslot-card',
    JSON.stringify({ kind: 'shell-exec', title: 'Nope' }),
    '```',
  ].join('\n');
  assert.deepEqual(parseInteractiveCards(unknownKind), [{ type: 'markdown', text: unknownKind }]);

  const nestedInOuterFence = [
    '````markdown',
    '```farmslot-card',
    JSON.stringify({
      kind: 'choice',
      title: 'Example inside docs fence',
      questions: [{ id: 'q1', prompt: 'Pick', options: [{ label: 'One' }] }],
    }),
    '```',
    '````',
  ].join('\n');
  assert.equal(hasInteractiveCards(nestedInOuterFence), false);
  assert.deepEqual(parseInteractiveCards(nestedInOuterFence), [
    { type: 'markdown', text: nestedInOuterFence },
  ]);
});

test('rejects invalid versions, duplicate labels/ids, wrong types, and oversized payloads', () => {
  assert.equal(
    validateInteractiveCard({
      version: 2,
      kind: 'dispatch',
      title: 'Unsupported version',
    }),
    null,
  );
  assert.equal(
    validateInteractiveCard({
      kind: 'choice',
      title: 'Empty questions',
      questions: [],
    }),
    null,
  );
  assert.equal(
    validateInteractiveCard({
      kind: 'choice',
      title: 'Too many questions',
      questions: Array.from({ length: 7 }, (_, i) => ({
        id: `q${i}`,
        prompt: `Prompt ${i}`,
        options: [{ label: 'Yes' }],
      })),
    }),
    null,
  );
  assert.equal(
    validateInteractiveCard({
      kind: 'choice',
      title: 'Duplicate option labels',
      questions: [
        {
          id: 'q1',
          prompt: 'Pick one',
          options: [{ label: 'Same' }, { label: ' Same ' }],
        },
      ],
    }),
    null,
  );
  assert.equal(
    validateInteractiveCard({
      kind: 'choice',
      title: 'Too many options',
      questions: [
        {
          id: 'q1',
          prompt: 'Pick one',
          options: Array.from({ length: 13 }, (_, i) => ({ label: `Option ${i}` })),
        },
      ],
    }),
    null,
  );
  assert.equal(
    validateInteractiveCard({
      kind: 'choice',
      title: 'Duplicate question ids',
      questions: [
        { id: 'dup', prompt: 'First', options: [{ label: 'A' }] },
        { id: 'dup', prompt: 'Second', options: [{ label: 'B' }] },
      ],
    }),
    null,
  );
  assert.equal(
    validateInteractiveCard({
      kind: 'dispatch',
      title: 'Bad field type',
      allowDirectDispatch: 'yes',
    }),
    null,
  );
  assert.equal(
    validateInteractiveCard({
      kind: 'dispatch',
      title: 'x'.repeat(201),
    }),
    null,
  );

  const oversizedJson = [
    '```farmslot-card',
    JSON.stringify({
      kind: 'dispatch',
      title: 'Huge',
      detail: 'a'.repeat(17_000),
    }),
    '```',
  ].join('\n');
  assert.deepEqual(parseInteractiveCards(oversizedJson), [
    { type: 'markdown', text: oversizedJson },
  ]);
});

test('formats choice and dispatch card replies cleanly', () => {
  const choiceCard: InteractiveChoiceCard = {
    kind: 'choice',
    title: 'Choose review depth',
    questions: [
      {
        id: 'depth',
        prompt: 'Validation depth',
        options: [{ label: 'Static code' }, { label: 'Full live proof' }],
      },
      {
        id: 'targets',
        prompt: 'Target surfaces',
        multiSelect: true,
        options: [{ label: 'Extension' }, { label: 'Mobile' }],
      },
    ],
  };

  assert.equal(
    formatChoiceCardReply(choiceCard, {
      depth: ['Full live proof'],
      targets: ['Extension', 'Mobile'],
    }),
    [
      'Selection — Choose review depth',
      '- Validation depth: Full live proof',
      '- Target surfaces: Extension, Mobile',
    ].join('\n'),
  );

  const dispatchCard: InteractiveDispatchCard = {
    kind: 'dispatch',
    title: 'Launch fix-bug run',
    project: 'farmslot-farm',
    task: 'FS-101',
  };

  assert.equal(
    formatDispatchCardReply(dispatchCard, {
      project: 'farmslot-farm',
      task: 'FS-101',
      flow: 'fix-bug',
      runner: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
      machine: 'macpro',
      slot: 'macpro-ff-1',
    }),
    [
      'Dispatch settings — Launch fix-bug run',
      '- Project: farmslot-farm',
      '- Task: FS-101',
      '- Flow: fix-bug',
      '- Runner: codex',
      '- Model: gpt-5.4',
      '- Effort: high',
      '- Machine: macpro',
      '- Slot: macpro-ff-1',
    ].join('\n'),
  );

  assert.equal(
    formatDispatchCardReply(dispatchCard, {}),
    'Dispatch settings — Launch fix-bug run: Confirmed defaults',
  );
});

test('supports extensible custom card kinds via InteractiveCardKindSpec without changing the parser', () => {
  interface BranchSyncCard extends InteractiveCardEnvelope {
    kind: 'branch-sync';
    branch: string;
  }

  const branchSyncSpec: InteractiveCardKindSpec<BranchSyncCard> = {
    kind: 'branch-sync',
    parse(raw, envelope) {
      const branch = typeof raw.branch === 'string' ? raw.branch.trim() : '';
      if (!branch) return null;
      return { ...envelope, kind: 'branch-sync', branch };
    },
  };

  const payload = JSON.stringify({
    version: 1,
    kind: 'branch-sync',
    title: 'Rebase onto origin/main',
    branch: 'feat/native-interactive-cards',
  });

  // Unknown without registration — falls back safely.
  assert.equal(parseInteractiveCardBlock(payload), null);

  // Parsed cleanly when kind spec is provided.
  const card = parseInteractiveCardBlock(payload, [branchSyncSpec]);
  assert.ok(card);
  assert.equal(card.kind, 'branch-sync');
  if (card.kind === 'branch-sync') {
    assert.equal(card.branch, 'feat/native-interactive-cards');
  }

  const segments = parseInteractiveCards(`\`\`\`farmslot-card\n${payload}\n\`\`\``, [
    branchSyncSpec,
  ]);
  assert.equal(segments.length, 1);
  assert.equal(segments[0]?.type, 'card');
});

test('derives card lifecycle phase and superseded/replaced entry keys', () => {
  assert.equal(deriveInteractiveCardPhase({}), 'open');
  assert.equal(deriveInteractiveCardPhase({ superseded: true }), 'replaced');
  assert.equal(
    deriveInteractiveCardPhase({ receipt: { phase: 'dismissed' }, superseded: true }),
    'dismissed',
  );
  assert.equal(
    deriveInteractiveCardPhase({
      receipt: { phase: 'submitted', summary: 'Canary first' },
      superseded: true,
    }),
    'submitted',
  );
  assert.equal(
    deriveInteractiveCardPhase({
      receipt: { phase: 'dispatched', runId: 'run-42', summary: 'farmslot-farm' },
      superseded: true,
    }),
    'dispatched',
  );

  const cardText = [
    '```farmslot-card',
    JSON.stringify({ kind: 'dispatch', title: 'Dispatch run', project: 'farmslot-farm' }),
    '```',
  ].join('\n');

  const superseded = resolveSupersededCardEntryKeys([
    { key: 1, kind: 'assistant', text: cardText },
    { key: 2, kind: 'assistant', text: 'Plain commentary without a card' },
    { key: 3, kind: 'assistant', text: cardText },
    { key: 4, kind: 'user', text: 'Actually run it on mini' },
    { key: 5, kind: 'assistant', text: cardText },
  ]);

  assert.equal(superseded.has(1), true);
  assert.equal(superseded.has(3), true);
  assert.equal(superseded.has(5), false);
});

test('parses navigate cards and typed semantic deep links while rejecting raw URLs, unknown keys, or unsafe IDs', () => {
  const valid = validateInteractiveCard({
    version: 1,
    kind: 'navigate',
    title: 'Inspect evidence and devices',
    detail: 'Jump straight into the run evidence tab or live device wall.',
    links: [
      {
        label: 'Open run evidence',
        description: 'Inspect recorded screenshots and video',
        target: { view: 'run', runId: 'run-2658', tab: 'evidence' },
      },
      {
        label: 'Open device wall',
        target: { view: 'devices', panes: ['macwork-1:ios-sim-1', 'mini-2:android-1'] },
      },
    ],
  });
  assert.ok(valid);
  assert.equal(valid.kind, 'navigate');
  if (valid.kind === 'navigate') {
    assert.equal(valid.links.length, 2);
  }

  // Navigate card requires at least 1 link.
  assert.equal(validateInteractiveCard({ kind: 'navigate', title: 'Empty', links: [] }), null);

  // Raw URLs, traversal, pane IDs without slotId:resourceId, and unsupported tabs are rejected.
  assert.equal(
    validateInteractiveCardTarget({ view: 'run', runId: 'run-1', url: 'https://evil.example' }),
    null,
  );
  assert.equal(validateInteractiveCardTarget({ view: 'run', runId: '../etc/passwd' }), null);
  assert.equal(validateInteractiveCardTarget({ view: 'run', runId: 'run-1', tab: 'logs' }), null);
  assert.equal(validateInteractiveCardTarget({ view: 'run', runId: 'run-1', tab: 'review' }), null);
  assert.equal(
    validateInteractiveCardTarget({ view: 'slot', slotId: 'slot-1', tab: 'screen' }),
    null,
  );
  assert.equal(validateInteractiveCardTarget({ view: 'devices', panes: ['macwork-1'] }), null);
  assert.equal(
    validateInteractiveCardTarget({ view: 'external', href: 'javascript:alert(1)' }),
    null,
  );
  assert.equal(
    validateInteractiveCardTarget({ view: 'pr', repo: 'invalid repo', number: 12 }),
    null,
  );
  assert.equal(validateInteractiveCardTarget({ view: 'pr', number: 123 }), null);
  assert.equal(validateInteractiveCardTarget({ view: 'pr', number: -5 }), null);
});

test('rejects prototype-polluting question IDs and unknown keys on built-in cards', () => {
  for (const badId of ['__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty']) {
    assert.equal(
      validateInteractiveCard({
        kind: 'choice',
        title: 'Bad question id',
        questions: [{ id: badId, prompt: 'Pick', options: [{ label: 'A' }] }],
      }),
      null,
      `expected ${badId} to be rejected`,
    );
  }

  // Unknown top-level or nested keys on built-in cards must fall back to plain markdown.
  const unknownTop = [
    '```farmslot-card',
    JSON.stringify({ kind: 'dispatch', title: 'Dispatch', extraField: 'nope' }),
    '```',
  ].join('\n');
  assert.deepEqual(parseInteractiveCards(unknownTop), [{ type: 'markdown', text: unknownTop }]);

  assert.equal(
    validateInteractiveCard({
      kind: 'choice',
      title: 'Unknown nested key',
      questions: [{ id: 'q1', prompt: 'Pick', options: [{ label: 'A', unexpected: true }] }],
    }),
    null,
  );

  // formatChoiceCardReply uses Map and Object.hasOwn safely.
  const choiceCard: InteractiveChoiceCard = {
    kind: 'choice',
    title: 'Safe lookup',
    questions: [{ id: 'track', prompt: 'Track', options: [{ label: 'Canary' }] }],
  };
  assert.equal(
    formatChoiceCardReply(choiceCard, new Map([['track', ['Canary']]])),
    'Selection — Safe lookup\n- Track: Canary',
  );
});

test('reconcileQueuedCardReceipt promotes submitted commands and unlocks cancelled or dropped commands', () => {
  const queued = { phase: 'queued' as const, commandId: 'cmd-99', summary: 'Canary first' };
  assert.equal(deriveInteractiveCardPhase({ receipt: queued }), 'queued');

  // Still queued while waiting for submission.
  assert.deepEqual(
    reconcileQueuedCardReceipt(
      queued,
      [{ commandId: 'cmd-99', state: 'pending', submitted: false, accepted: false }],
      [],
    ),
    queued,
  );

  // Promoted to submitted when receipt or transcript confirms submission.
  assert.deepEqual(
    reconcileQueuedCardReceipt(
      queued,
      [{ commandId: 'cmd-99', state: 'accepted', submitted: true, accepted: true }],
      [],
    ),
    { phase: 'submitted', summary: 'Canary first' },
  );
  assert.deepEqual(
    reconcileQueuedCardReceipt(queued, [], [{ type: 'command.submitted', commandId: 'cmd-99' }]),
    { phase: 'submitted', summary: 'Canary first' },
  );

  // Unlocked back to open when cancelled or dropped unseen.
  assert.equal(
    reconcileQueuedCardReceipt(
      queued,
      [
        {
          commandId: 'cmd-99',
          state: 'failed',
          submitted: false,
          accepted: false,
          outcome: 'cancelled',
        },
      ],
      [],
    ),
    undefined,
  );
  assert.equal(
    reconcileQueuedCardReceipt(
      queued,
      [{ commandId: 'cmd-99', state: 'failed', submitted: false, accepted: false }],
      [],
    ),
    undefined,
  );
});

test('resolves every semantic card target to valid Command Center and Companion routes', () => {
  const cases = [
    {
      target: { view: 'run' as const, runId: 'run-42' },
      cc: '#run/run-42',
      companion: { pathname: '/run/run-42' },
    },
    {
      target: { view: 'run' as const, runId: 'run-42', tab: 'evidence' as const },
      cc: '#run/run-42?panel=evidence&tab=evidence',
      companion: { pathname: '/workspace/run/run-42/evidence' },
    },
    {
      target: { view: 'run' as const, runId: 'run-42', tab: 'timeline' as const },
      cc: '#run/run-42?panel=timeline',
      companion: { pathname: '/workspace/run/run-42/timeline' },
    },
    {
      target: { view: 'slot' as const, slotId: 'macpro-ff-1', tab: 'overview' as const },
      cc: '#slot/macpro-ff-1',
      companion: { pathname: '/slot/macpro-ff-1' },
    },
    {
      target: { view: 'slot' as const, slotId: 'macpro-ff-1', tab: 'terminal' as const },
      cc: '#terminal/macpro-ff-1',
      companion: { pathname: '/terminal/macpro-ff-1' },
    },
    {
      target: { view: 'devices' as const, panes: ['macwork-1:ios-sim-1', 'mini-2:android-1'] },
      cc: '#devices?devicePanes=macwork-1%3Aios-sim-1&devicePanes=mini-2%3Aandroid-1',
      companion: { pathname: '/(tabs)/fleet' },
    },
    {
      target: { view: 'pr' as const, repo: 'deeeed/farmslot', number: 2658 },
      cc: '#prs?repo=deeeed%2Ffarmslot&pr=2658',
      companion: { pathname: '/(tabs)/prs', params: { repo: 'deeeed/farmslot', pr: '2658' } },
    },
    {
      target: { view: 'backlog' as const, itemId: 'bl_42' },
      cc: '#backlog?item=bl_42',
      companion: { pathname: '/backlog/bl_42' },
    },
    {
      target: { view: 'backlog' as const },
      cc: '#backlog',
      companion: { pathname: '/(tabs)/backlog' },
    },
    {
      target: { view: 'settings' as const },
      cc: '#config',
      companion: { pathname: '/(tabs)/settings' },
    },
  ];

  for (const item of cases) {
    const ccRoute = resolveCommandCenterCardTarget(item.target);
    assert.equal(ccRoute, item.cc);
    assert.equal(
      validViewRoute(ccRoute),
      true,
      `Command Center route must satisfy validViewRoute: ${ccRoute}`,
    );
    assert.deepEqual(resolveCompanionCardTarget(item.target), item.companion);
  }
});

test('keeps farmslot-card examples inside list-indented outer code fences as inert markdown', () => {
  const indentedOuterFence = [
    '- How to emit a dispatch card:',
    '',
    '    ````markdown',
    '  ```farmslot-card',
    JSON.stringify({
      kind: 'dispatch',
      title: 'Example inside list item',
      project: 'farmslot-farm',
      task: 'deeeed/farmslot#1234',
      flow: 'review-pr',
    }),
    '  ```',
    '    ````',
    '',
    'That block above is documentation, not a live card.',
  ].join('\n');

  assert.equal(hasInteractiveCards(indentedOuterFence), false);
  assert.deepEqual(parseInteractiveCards(indentedOuterFence), [
    { type: 'markdown', text: indentedOuterFence },
  ]);
});

test('keeps farmslot-card examples inside bullet-line and blockquote-prefixed outer fences as inert markdown', () => {
  const samplePayload = JSON.stringify({
    kind: 'choice',
    title: 'Doc example',
    questions: [{ id: 'q', prompt: 'Pick', options: [{ label: 'Yes' }] }],
  });

  const bulletOuterFence = [
    '- ````markdown',
    '  ```farmslot-card',
    samplePayload,
    '  ```',
    '  ````',
  ].join('\n');
  assert.equal(hasInteractiveCards(bulletOuterFence), false);
  assert.deepEqual(parseInteractiveCards(bulletOuterFence), [
    { type: 'markdown', text: bulletOuterFence },
  ]);

  const orderedListOuterFence = [
    '1. ````markdown',
    '   ```farmslot-card',
    samplePayload,
    '   ```',
    '   ````',
  ].join('\n');
  assert.equal(hasInteractiveCards(orderedListOuterFence), false);
  assert.deepEqual(parseInteractiveCards(orderedListOuterFence), [
    { type: 'markdown', text: orderedListOuterFence },
  ]);

  const blockquoteOuterFence = [
    '> ````markdown',
    '> ```farmslot-card',
    `> ${samplePayload}`,
    '> ```',
    '> ````',
  ].join('\n');
  assert.equal(hasInteractiveCards(blockquoteOuterFence), false);
  assert.deepEqual(parseInteractiveCards(blockquoteOuterFence), [
    { type: 'markdown', text: blockquoteOuterFence },
  ]);

  // A top-level outer fence must NOT be closed prematurely by a `> ```` ` or 4+-space indented line.
  const topLevelWithIndentedFenceInside = [
    '````markdown',
    '> ````',
    '    ````',
    '```farmslot-card',
    samplePayload,
    '```',
    '````',
  ].join('\n');
  assert.equal(hasInteractiveCards(topLevelWithIndentedFenceInside), false);
  assert.deepEqual(parseInteractiveCards(topLevelWithIndentedFenceInside), [
    { type: 'markdown', text: topLevelWithIndentedFenceInside },
  ]);

  // Verify dispatching & dispatch-uncertain phases derive cleanly and take precedence over superseded.
  assert.equal(
    deriveInteractiveCardPhase({
      receipt: { phase: 'dispatching', summary: 'farmslot-farm · review-pr' },
      superseded: true,
    }),
    'dispatching',
  );
  assert.equal(
    deriveInteractiveCardPhase({
      receipt: {
        phase: 'dispatch-uncertain',
        summary: 'farmslot-farm · review-pr',
        message: 'Dispatch status unknown — check Runs before retrying',
      },
      superseded: true,
    }),
    'dispatch-uncertain',
  );
});
