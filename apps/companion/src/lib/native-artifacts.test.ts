import assert from 'node:assert/strict';
import test from 'node:test';

import type { InteractiveCardReceipt, NativeSessionEvent } from '@farmslot/protocol';
import { nativeTimeline } from '@farmslot/protocol/client-cache';

import { extractConversationArtifacts } from './native-artifacts';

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
    ['choice', 'dispatch', 'confirm', 'review-gate', 'navigate', 'media', 'diff', 'visual'],
  );
  assert.equal(artifacts[0]!.receiptLabel, 'Sent');
  assert.equal(artifacts[2]!.receiptLabel, 'Dismissed');
  assert.equal(artifacts[6]!.summary, '1 file · +9 −2');
  assert.equal(artifacts[7]!.kindLabel, 'Visual');
  assert.equal(artifacts[7]!.summary, 'Build -> Test -> Deploy stages');
});
