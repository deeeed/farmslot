import assert from 'node:assert/strict';
import test from 'node:test';

import {
  formatChoiceCardReply,
  type InteractiveCardReceipt,
  type NativeSessionEvent,
  type NativeSessionInfo,
} from '@farmslot/protocol';
import { interactiveCardKeys, nativeTimeline } from '@farmslot/protocol/client-cache';
import { applyQueuedCardReplies } from '@farmslot/protocol/native-session-models/artifacts';

import '../../testing/page-globals.js';

import { litText } from '../../testing/lit-text.js';

import {
  countConversationArtifactDecisions,
  extractConversationArtifacts,
  renderConversationArtifactsDrawer,
} from './native-artifacts-drawer.js';
import { renderNativeSessionHeader } from './native-session-header.js';

function assistantEvent(sequence: number, text: string, commandId: string): NativeSessionEvent {
  return {
    sessionId: 'sess-art',
    generation: '1',
    sequence,
    commandId,
    at: new Date(1_700_000_000_000 + sequence * 1000).toISOString(),
    type: 'text.delta',
    text,
  };
}

function cardFence(payload: Record<string, unknown>): string {
  return `\`\`\`farmslot-card\n${JSON.stringify(payload)}\n\`\`\``;
}

test('extractConversationArtifacts derives every supported interactive card kind including future visual cards', () => {
  const events: NativeSessionEvent[] = [
    {
      sessionId: 'sess-art',
      generation: '1',
      sequence: 1,
      commandId: 'c1',
      at: new Date(1_700_000_001_000).toISOString(),
      type: 'command.submitted',
      text: cardFence({ kind: 'confirm', title: 'Should ignore user messages' }),
    },
    assistantEvent(
      2,
      [
        'Choose strategy:',
        cardFence({
          kind: 'choice',
          title: 'Pick rollout mode',
          questions: [
            {
              id: 'q1',
              prompt: 'Rollout pace',
              options: [{ label: 'Canary' }, { label: 'Full' }],
            },
          ],
        }),
        cardFence({
          kind: 'diff',
          title: 'Router cleanup',
          summary: { filesChanged: 2, additions: 14, deletions: 5 },
          files: [{ path: 'src/router.ts', additions: 14, deletions: 5 }],
        }),
      ].join('\n\n'),
      'c1',
    ),
    {
      sessionId: 'sess-art',
      generation: '1',
      sequence: 3,
      commandId: 'c1',
      at: new Date(1_700_000_003_000).toISOString(),
      type: 'turn.completed',
      status: 'completed',
    },
    assistantEvent(
      4,
      [
        cardFence({
          kind: 'dispatch',
          title: 'Run mobile QA',
          project: 'metamask-mobile',
          flow: 'qa',
        }),
        cardFence({
          kind: 'confirm',
          title: 'Delete stale worktree',
          severity: 'warning',
          steps: ['Prune branch', 'Remove folder'],
        }),
        cardFence({
          kind: 'review-gate',
          title: 'PR #42 Gate',
          runId: 'run-42',
          ticket: 'ENG-42',
          actions: [{ id: 'approve', label: 'Approve' }],
        }),
      ].join('\n\n'),
      'c2',
    ),
    {
      sessionId: 'sess-art',
      generation: '1',
      sequence: 5,
      commandId: 'c2',
      at: new Date(1_700_000_005_000).toISOString(),
      type: 'turn.completed',
      status: 'completed',
    },
    assistantEvent(
      6,
      [
        cardFence({
          kind: 'navigate',
          title: 'Open slot view',
          links: [{ label: 'Inspect mmdev', target: { view: 'slot', slotId: 'mmdev' } }],
        }),
        cardFence({
          kind: 'media',
          title: 'Proof screenshots',
          items: [
            {
              kind: 'image',
              label: 'Home screen',
              runId: 'run-42',
              artifactPath: 'proof/home.png',
            },
          ],
        }),
        cardFence({
          kind: 'visual',
          title: 'Fleet Architecture Map',
          summary: 'Gateway -> Nodes -> Simulators topology',
          html: '<section><h1>Fleet</h1></section>',
        }),
      ].join('\n\n'),
      'c3',
    ),
  ];

  const entries = nativeTimeline(events, { includeThinking: true });
  const receipts = new Map<string, InteractiveCardReceipt>([
    ['local:sess-art:2:0', { phase: 'submitted', summary: 'Canary' }],
    ['local:sess-art:4:0', { phase: 'dispatched', runId: 'run-99', summary: 'Dispatched' }],
  ]);

  const artifacts = extractConversationArtifacts(entries, {
    sessionScope: 'local:sess-art',
    cardReceipts: receipts,
  });

  assert.deepEqual(
    artifacts.map((item) => item.kind),
    ['choice', 'diff', 'dispatch', 'confirm', 'review-gate', 'navigate', 'media', 'visual'],
  );
  assert.equal(artifacts[0]!.receiptLabel, 'Sent');
  assert.match(artifacts[1]!.summary, /2 files · \+14 −5/);
  assert.equal(artifacts[2]!.receiptLabel, 'Dispatched');
  assert.match(artifacts[3]!.summary, /warning · 2 steps/);
  assert.equal(artifacts[7]!.kindLabel, 'Visual');
  assert.equal(artifacts[7]!.summary, 'Gateway -> Nodes -> Simulators topology');

  const drawerMarkup = litText(
    renderConversationArtifactsDrawer({
      open: true,
      items: artifacts,
      onClose: () => {},
      onSelect: () => {},
    }),
  );
  assert.match(drawerMarkup, /native-artifacts-drawer/);
  assert.match(drawerMarkup, /Cards \(8\)/);
  // Unanswered diff/navigate/media/visual are info cards; the confirm and review gate stay open.
  assert.match(drawerMarkup, /Open \(2\)/);
  assert.match(drawerMarkup, /Past \(6\)/);
  assert.match(drawerMarkup, /native-artifact-item-\d+-\d+-handle/);
  assert.match(drawerMarkup, /Fleet Architecture Map/);
  assert.match(drawerMarkup, /Dispatched/);
});

test('visual card before another card shares canonical built-in segment indexes with transcript receipts', () => {
  const entries = nativeTimeline(
    [
      assistantEvent(
        10,
        [
          cardFence({
            kind: 'visual',
            title: 'Overview Diagram',
            summary: 'Visual first',
            html: '<div>Diagram</div>',
          }),
          cardFence({
            kind: 'confirm',
            title: 'Apply migration',
            severity: 'warning',
          }),
        ].join('\n\n'),
        'c10',
      ),
    ],
    { includeThinking: true },
  );
  const [visualKey, confirmKey] = interactiveCardKeys(entries[0]!).map(
    (key) => `local:sess-art:${key}`,
  );
  const receipts = new Map<string, InteractiveCardReceipt>([
    [confirmKey!, { phase: 'submitted', summary: 'Confirmed' }],
  ]);
  const artifacts = extractConversationArtifacts(entries, {
    sessionScope: 'local:sess-art',
    cardReceipts: receipts,
  });
  assert.equal(artifacts.length, 2);
  assert.equal(artifacts[0]!.kind, 'visual');
  assert.equal(artifacts[0]!.cardKey, visualKey);
  assert.equal(artifacts[0]!.receiptLabel, undefined);
  assert.equal(artifacts[1]!.kind, 'confirm');
  assert.equal(artifacts[1]!.cardKey, confirmKey);
  assert.equal(artifacts[1]!.receiptLabel, 'Sent');
});

test('header renders display mode toggle and a Cards badge that leads with open decisions', () => {
  const session: NativeSessionInfo = {
    id: 'sess-1',
    executionNodeId: 'local',
    hostPid: 1,
    ownerPrincipalId: 'owner',
    runner: 'claude',
    executable: '/usr/local/bin/claude',
    accountMode: 'native',
    state: 'idle',
    cwd: '/tmp/repo',
    mode: 'default',
    generation: '1',
    version: '1.0.0',
    nativeSessionId: 'native-1',
    accountContextId: 'acct-1',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      interrupt: true,
      steer: true,
      questions: true,
      approvals: true,
      resume: false,
    },
  };
  const baseContext = {
    selectedId: 'sess-1',
    selectedNodeId: 'local',
    session,
    connected: true,
    caughtUp: true,
    busy: false,
    workspace: false,
    workspaceAllowed: false,
    taskHistory: false,
    fullscreen: false,
    requestCount: 0,
    toggleFullscreen() {},
    refresh() {},
    toggleWorkspace() {},
    displayMode: 'quiet' as const,
    onCycleDisplayMode() {},
    artifactsOpen: false,
    onToggleArtifacts() {},
  };

  const withoutArtifacts = litText(renderNativeSessionHeader({ ...baseContext, artifactCount: 0 }));
  assert.match(withoutArtifacts, /native-display-mode-toggle/);
  assert.match(withoutArtifacts, /Quiet/);
  assert.doesNotMatch(withoutArtifacts, /native-artifacts-toggle/);

  const withArtifacts = litText(renderNativeSessionHeader({ ...baseContext, artifactCount: 3 }));
  assert.match(withArtifacts, /native-artifacts-toggle/);
  assert.match(withArtifacts, /Cards \(3\)/);

  const withOpen = litText(
    renderNativeSessionHeader({ ...baseContext, artifactCount: 3, openDecisionCount: 2 }),
  );
  assert.match(withOpen, /Cards: 2 open/);
  assert.doesNotMatch(withOpen, /Cards \(3\)/);
});

test('a card whose reply waits in the host queue is past, not open, in the drawer and header count', () => {
  const choice = {
    kind: 'choice',
    id: 'rollout',
    title: 'Pick rollout',
    questions: [{ id: 'track', prompt: 'Track', options: [{ label: 'Canary' }] }],
  };
  const entries = nativeTimeline(
    [assistantEvent(1, cardFence(choice), 'c1'), assistantEvent(2, cardFence(choice), 'c2')],
    { includeThinking: true },
  );
  const extracted = extractConversationArtifacts(entries, { sessionScope: 'local:sess-art' });
  const items = applyQueuedCardReplies(extracted, [
    {
      commandId: 'reply',
      queued: true,
      submitted: false,
      state: 'pending',
      text:
        extracted[1]?.card.kind === 'choice'
          ? formatChoiceCardReply(extracted[1].card, { track: ['Canary'] })
          : '',
    },
  ]);
  assert.equal(countConversationArtifactDecisions(items).openDecisionCount, 0);
  const drawer = litText(
    renderConversationArtifactsDrawer({
      open: true,
      items,
      onClose: () => {},
      onSelect: () => {},
      onDismiss: () => {},
    }),
  ).replace(/\s+/g, ' ');
  assert.match(drawer, /Open \(0\)/);
  assert.match(drawer, /Past \(2\)/);
  assert.match(drawer, /Queued/);
  assert.doesNotMatch(drawer, /dismiss/);
});
