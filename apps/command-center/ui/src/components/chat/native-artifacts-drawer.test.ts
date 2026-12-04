import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  InteractiveCardReceipt,
  NativeSessionEvent,
  NativeSessionInfo,
  PersistedChatArtifactSummary,
} from '@farmslot/protocol';
import { nativeTimeline } from '@farmslot/protocol/client-cache';

import { litText } from '../../testing/lit-text.js';

import {
  extractConversationArtifacts,
  mergeConversationArtifacts,
  renderConversationArtifactsDrawer,
  renderStandaloneHtmlPreviewModal,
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
  assert.match(drawerMarkup, /Artifacts \(8\)/);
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
  const receipts = new Map<string, InteractiveCardReceipt>([
    ['local:sess-art:10:1', { phase: 'submitted', summary: 'Confirmed' }],
  ]);
  const artifacts = extractConversationArtifacts(entries, {
    sessionScope: 'local:sess-art',
    cardReceipts: receipts,
  });
  assert.equal(artifacts.length, 2);
  assert.equal(artifacts[0]!.kind, 'visual');
  assert.equal(artifacts[0]!.cardKey, 'local:sess-art:10:0');
  assert.equal(artifacts[0]!.receiptLabel, undefined);
  assert.equal(artifacts[1]!.kind, 'confirm');
  assert.equal(artifacts[1]!.cardKey, 'local:sess-art:10:1');
  assert.equal(artifacts[1]!.receiptLabel, 'Sent');
});

test('header renders display mode toggle and shows Artifacts (N) badge only when N > 0', () => {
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
    sessions: [],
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
    select() {},
    refresh() {},
    toggleWorkspace() {},
    sessionChoice: () => 'local:sess-1',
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
  assert.match(withArtifacts, /Artifacts \(3\)/);
});

test('mergeConversationArtifacts merges This session with rollover-persisted Recent visuals & HTML and deduplicates active session cards', () => {
  const entries = nativeTimeline(
    [
      assistantEvent(
        20,
        cardFence({
          kind: 'visual',
          id: 'vis-active',
          title: 'Active Architecture',
          summary: 'Current session visual',
          html: '<div id="active">Active</div>',
        }),
        'c20',
      ),
    ],
    { includeThinking: true },
  );
  const sessionItems = extractConversationArtifacts(entries, { sessionScope: 'local:sess-new' });
  const persisted: PersistedChatArtifactSummary[] = [
    {
      id: '11111111-1111-4111-8111-111111111111',
      kind: 'visual',
      title: 'Active Architecture',
      summary: 'Duplicate of active session card',
      createdAt: '2026-12-04T00:05:00.000Z',
      updatedAt: '2026-12-04T00:05:00.000Z',
      byteLength: 32,
      sourceKind: 'chat-visual',
      sessionId: 'sess-new',
      entryKey: 20,
      cardIndex: 0,
      cardId: 'vis-active',
      httpPath: '/api/copilot-artifact?id=11111111-1111-4111-8111-111111111111',
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      kind: 'html',
      title: 'Eval Comparison Report',
      summary: 'Run run-99 · artifacts/report.html',
      createdAt: '2026-12-04T00:04:00.000Z',
      updatedAt: '2026-12-04T00:04:00.000Z',
      byteLength: 4200,
      sourceKind: 'run-report',
      runId: 'run-99',
      reportPath: 'artifacts/report.html',
      httpPath: '/api/copilot-artifact?id=22222222-2222-4222-8222-222222222222',
    },
    {
      id: '33333333-3333-4333-8333-333333333333',
      kind: 'visual',
      title: 'Pre-Rollover Sequence',
      summary: 'Survived 65% context rollover',
      createdAt: '2026-12-04T00:01:00.000Z',
      updatedAt: '2026-12-04T00:01:00.000Z',
      byteLength: 240,
      sourceKind: 'chat-visual',
      sessionId: 'sess-prev',
      entryKey: 4,
      cardIndex: 0,
      httpPath: '/api/copilot-artifact?id=33333333-3333-4333-8333-333333333333',
    },
  ];

  const merged = mergeConversationArtifacts(sessionItems, persisted, 'sess-new');
  assert.equal(merged.sessionItems.length, 1);
  assert.equal(merged.recentItems.length, 2);
  assert.equal(merged.totalCount, 3);
  assert.equal(merged.recentItems[0]?.title, 'Eval Comparison Report');
  assert.equal(merged.recentItems[1]?.title, 'Pre-Rollover Sequence');

  const drawerMarkup = litText(
    renderConversationArtifactsDrawer({
      open: true,
      items: merged.sessionItems,
      recentItems: merged.recentItems,
      onClose: () => {},
      onSelect: () => {},
      onJumpToMessage: () => {},
      onSelectRecent: () => {},
    }),
  );
  assert.match(drawerMarkup, /Artifacts \(3\)/);
  assert.match(drawerMarkup, /This session \(1\)/);
  assert.match(drawerMarkup, /Recent visuals &amp; HTML \(2\)/);
  assert.match(drawerMarkup, /native-artifact-jump-20-0/);
  assert.match(drawerMarkup, /Jump to message/);
  assert.match(drawerMarkup, /native-recent-artifact-item-22222222-2222-4222-8222-222222222222/);
  assert.match(drawerMarkup, /Eval Comparison Report/);
  assert.match(drawerMarkup, /Pre-Rollover Sequence/);

  // Drawer stays open after rollover when This session is empty but Recent visuals & HTML has items.
  const rolloverMarkup = litText(
    renderConversationArtifactsDrawer({
      open: true,
      items: [],
      recentItems: merged.recentItems,
      onClose: () => {},
      onSelect: () => {},
      onSelectRecent: () => {},
    }),
  );
  assert.match(rolloverMarkup, /Artifacts \(2\)/);
  assert.match(rolloverMarkup, /Recent visuals &amp; HTML \(2\)/);
  assert.doesNotMatch(rolloverMarkup, /native-artifacts-section-session/);
});

test('renderStandaloneHtmlPreviewModal renders sandbox="allow-scripts" iframe without allow-same-origin and enforces offline CSP', () => {
  const modalMarkup = litText(
    renderStandaloneHtmlPreviewModal({
      open: true,
      title: 'Eval Comparison Report',
      summary: 'Run run-99 · artifacts/report.html',
      htmlContent:
        '<!DOCTYPE html><html><head><base href="https://evil.example/"></head><body><h1>Scores</h1><script>window.x = 1;</script></body></html>',
      onClose: () => {},
    }),
  );
  assert.match(modalMarkup, /html-artifact-modal/);
  assert.match(modalMarkup, /html-artifact-modal-iframe/);
  assert.match(modalMarkup, /sandbox="allow-scripts"/);
  assert.match(modalMarkup, /referrerpolicy="no-referrer"/);
  assert.doesNotMatch(modalMarkup, /allow-same-origin/i);
  assert.match(modalMarkup, /default-src 'none'/);
  assert.match(modalMarkup, /connect-src 'none'/);
  assert.match(modalMarkup, /frame-src 'none'/);
  assert.doesNotMatch(modalMarkup, /navigate-to/i);
  assert.match(modalMarkup, /window\.navigation/);
  assert.ok(
    modalMarkup.indexOf("default-src 'none'") < modalMarkup.indexOf('window.x = 1;'),
    'CSP meta must precede author scripts',
  );
  assert.doesNotMatch(modalMarkup, /evil\.example/i);
});
