import assert from 'node:assert/strict';
import test from 'node:test';

import type { InteractiveCardReceipt, NativeSessionEvent } from '@farmslot/protocol';
import { interactiveCardKeys, nativeTimeline } from '@farmslot/protocol/client-cache';

import {
  applyQueuedCardReplies,
  extractConversationArtifacts,
  getEffectiveConversationArtifacts,
  queuedCardReplyReceipts,
  splitConversationArtifacts,
} from './native-artifacts';

function cardFence(payload: Record<string, unknown>): string {
  return `\`\`\`farmslot-card\n${JSON.stringify(payload)}\n\`\`\``;
}

test('Companion extractConversationArtifacts derives all interactive card types including visual cards', () => {
  const events: NativeSessionEvent[] = [
    {
      sessionId: 'sess-c',
      generation: '1',
      sequence: 1,
      commandId: 'c1',
      at: new Date(1_700_000_001_000).toISOString(),
      type: 'command.submitted',
      text: cardFence({ kind: 'confirm', title: 'User card ignored' }),
    },
    {
      sessionId: 'sess-c',
      generation: '1',
      sequence: 2,
      commandId: 'c1',
      at: new Date(1_700_000_002_000).toISOString(),
      type: 'text.delta',
      text: [
        cardFence({
          kind: 'choice',
          title: 'Choose deploy lane',
          questions: [{ id: 'q1', prompt: 'Lane', options: [{ label: 'Preview' }] }],
        }),
        cardFence({
          kind: 'dispatch',
          title: 'Dispatch CI run',
          project: 'farmslot',
          runner: 'codex',
        }),
        cardFence({
          kind: 'confirm',
          title: 'Reset simulator',
          severity: 'destructive',
          steps: ['Erase content'],
        }),
        cardFence({
          kind: 'review-gate',
          title: 'Gate #11',
          runId: 'run-11',
          actions: [{ id: 'approve', label: 'Approve' }],
        }),
        cardFence({
          kind: 'navigate',
          title: 'Open run',
          links: [{ label: 'Run #11', target: { view: 'run', runId: 'run-11' } }],
        }),
        cardFence({
          kind: 'media',
          title: 'Proof capture',
          items: [
            {
              kind: 'image',
              label: 'Shot 1',
              runId: 'run-11',
              artifactPath: 'proof/shot1.png',
            },
          ],
        }),
        cardFence({
          kind: 'diff',
          title: 'Header tweaks',
          summary: { filesChanged: 1, additions: 9, deletions: 2 },
          files: [{ path: 'header.tsx', additions: 9, deletions: 2 }],
        }),
        cardFence({
          kind: 'visual',
          title: 'Pipeline Diagram',
          summary: 'Build -> Test -> Deploy stages',
          html: '<section><h1>Pipeline</h1></section>',
        }),
        cardFence({
          kind: 'client-setting',
          title: 'Steer running turns',
          setting: 'chat.composer.delivery',
          value: 'steer',
        }),
      ].join('\n\n'),
    },
  ];

  const entries = nativeTimeline(events, { includeThinking: true });
  const receipts: Record<string, InteractiveCardReceipt> = {
    'local:sess-c:2:0': { phase: 'submitted', summary: 'Preview' },
    'local:sess-c:2:2': { phase: 'dismissed' },
  };
  const artifacts = extractConversationArtifacts(entries, {
    sessionScope: 'local:sess-c',
    cardReceipts: receipts,
  });

  assert.deepEqual(
    artifacts.map((item) => item.kind),
    [
      'choice',
      'dispatch',
      'confirm',
      'review-gate',
      'navigate',
      'media',
      'diff',
      'visual',
      'client-setting',
    ],
  );
  assert.equal(artifacts[0]!.receiptLabel, 'Sent');
  assert.equal(artifacts[2]!.receiptLabel, 'Dismissed');
  assert.equal(artifacts[6]!.summary, '1 file · +9 −2');
  assert.equal(artifacts[7]!.kindLabel, 'Visual');
  assert.equal(artifacts[7]!.summary, 'Build -> Test -> Deploy stages');
  assert.equal(artifacts[8]!.summary, 'While a turn is running: Steer');
});

test('Companion applyQueuedCardReplies tracks host-queued replies across same-id reissues', () => {
  const card = {
    id: 'release-target',
    kind: 'choice',
    title: 'Release target',
    questions: [{ id: 'q1', prompt: 'Target', options: [{ label: 'Canary' }, { label: 'Prod' }] }],
  };
  const events: NativeSessionEvent[] = [
    {
      sessionId: 'sess-q',
      generation: '1',
      sequence: 1,
      commandId: 'c1',
      at: new Date(1_700_000_001_000).toISOString(),
      type: 'text.delta',
      text: cardFence(card),
    },
    {
      sessionId: 'sess-q',
      generation: '1',
      sequence: 2,
      commandId: 'c2',
      at: new Date(1_700_000_002_000).toISOString(),
      type: 'text.delta',
      text: cardFence(card),
    },
  ];
  const entries = nativeTimeline(events, { includeThinking: true });
  const [firstKey, secondKey] = entries.map(
    (entry) => `local:sess-q:${interactiveCardKeys(entry)[0]}`,
  );
  const localReceipts: Record<string, InteractiveCardReceipt> = {
    [firstKey!]: { phase: 'queued', commandId: 'card-reply', summary: 'Canary' },
  };
  const extracted = extractConversationArtifacts(entries, {
    sessionScope: 'local:sess-q',
    cardReceipts: localReceipts,
  });
  const commands = [
    { commandId: 'other-queued', queued: true, submitted: false, state: 'accepted', text: 'Wait' },
    {
      commandId: 'card-reply',
      queued: true,
      submitted: false,
      state: 'accepted',
      text: 'Card response: Release target\n- Target: Canary',
    },
  ] as const;

  const queued = queuedCardReplyReceipts(extracted, commands);
  assert.deepEqual(queued, {
    [secondKey!]: { phase: 'queued', commandId: 'card-reply', summary: 'Canary' },
  });

  const projected = applyQueuedCardReplies(extracted, commands);
  const { open, past } = splitConversationArtifacts(projected);
  assert.equal(open.length, 0);
  assert.equal(past.length, 2);
  assert.equal(past[0]!.cardKey, secondKey);
  assert.equal(past[0]!.decisionState, 'pending');
  assert.equal(past[0]!.receiptLabel, 'Queued');
  assert.equal(past[0]!.receiptSummary, 'Canary');

  const first = getEffectiveConversationArtifacts(entries, {
    sessionScope: 'local:sess-q',
    cardReceipts: localReceipts,
    commands: [],
  });
  const second = getEffectiveConversationArtifacts(entries, {
    sessionScope: 'local:sess-q',
    cardReceipts: localReceipts,
    commands: [
      {
        commandId: 'plain-follow-up',
        queued: true,
        submitted: false,
        state: 'accepted',
        text: 'Note',
      },
    ],
  });
  // Receipt-only update with no matching card reply reuses the cached base extraction reference.
  assert.equal(second, first);

  const withQueuedReply = getEffectiveConversationArtifacts(entries, {
    sessionScope: 'local:sess-q',
    cardReceipts: localReceipts,
    commands,
  });
  const repeated = getEffectiveConversationArtifacts(entries, {
    sessionScope: 'local:sess-q',
    cardReceipts: localReceipts,
    commands,
  });
  assert.equal(repeated, withQueuedReply);
  assert.equal(withQueuedReply[1]!.decisionState, 'pending');
  assert.equal(withQueuedReply[1]!.receiptLabel, 'Queued');
});
