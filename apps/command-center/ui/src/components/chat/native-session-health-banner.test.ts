import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeSessionInfo } from '@farmslot/protocol';
import { buildContextFillMetrics } from '@farmslot/protocol/client-cache';
import {
  evaluateNativeSessionHealth,
  resolveNativeSessionHealthPolicy,
} from '@farmslot/protocol/native-session-models';

import { litButtonClick, litText } from '../../testing/lit-text.js';

import {
  renderHostSessionHealthBanner,
  renderSessionHealthBanner,
  type SessionHealthBannerHost,
} from './native-session-health-banner.js';

const MIB = 1024 * 1024;
const NOW = Date.parse('2026-12-19T00:00:00.000Z');
const NOOP_ACTIONS = {
  onCompact: () => {},
  onHandover: () => {},
  onDismiss: () => {},
  onExpand: () => {},
};

test('renderSessionHealthBanner renders compact single-line strip with Dismiss for both warn and critical', () => {
  const critical = evaluateNativeSessionHealth({ journalBytes: 760 * MIB, now: NOW });
  const criticalMarkup = litText(
    renderSessionHealthBanner(
      {
        evaluation: critical,
        displayState: 'expanded',
        canCompact: true,
        canStartHere: true,
      },
      NOOP_ACTIONS,
    ),
  );
  assert.match(criticalMarkup, /data-testid="native-session-health-banner"/);
  assert.match(criticalMarkup, /data-tone=critical/);
  assert.match(criticalMarkup, /role=alert/);
  assert.match(criticalMarkup, /760 MB/);
  assert.match(criticalMarkup, /Session too large/);
  assert.match(criticalMarkup, /data-testid="native-session-health-compact"/);
  assert.match(criticalMarkup, /Compact/);
  assert.match(criticalMarkup, /data-testid="native-session-health-handover"/);
  assert.match(criticalMarkup, /Hand over/);
  assert.match(criticalMarkup, /data-testid="native-session-health-dismiss"/);
  assert.match(criticalMarkup, /Dismiss/);

  const warn = evaluateNativeSessionHealth({ fillPercent: 74, now: NOW });
  const warnMarkup = litText(
    renderSessionHealthBanner(
      {
        evaluation: warn,
        displayState: 'expanded',
        canCompact: false,
        canStartHere: false,
      },
      NOOP_ACTIONS,
    ),
  );
  assert.match(warnMarkup, /data-tone=warn/);
  assert.match(warnMarkup, /role=status/);
  assert.match(warnMarkup, /74% ctx/);
  assert.match(warnMarkup, /Session growing/);
  assert.doesNotMatch(warnMarkup, /data-testid="native-session-health-compact"/);
  assert.match(warnMarkup, /Copy brief/);
  assert.match(warnMarkup, /data-testid="native-session-health-dismiss"/);
});

test('renderSessionHealthBanner renders collapsed tappable red/amber pill with highest-severity metric', () => {
  const criticalJournal = evaluateNativeSessionHealth({
    fillPercent: 72,
    journalBytes: 760 * MIB,
    now: NOW,
  });
  const criticalPill = litText(
    renderSessionHealthBanner(
      {
        evaluation: criticalJournal,
        displayState: 'collapsed',
        canCompact: true,
        canStartHere: true,
      },
      NOOP_ACTIONS,
    ),
  );
  assert.match(criticalPill, /data-testid="native-session-health-pill"/);
  assert.match(criticalPill, /data-tone=critical/);
  assert.match(criticalPill, /aria-expanded="false"/);
  assert.match(criticalPill, /760 MB/);
  assert.doesNotMatch(criticalPill, /data-testid="native-session-health-banner"/);

  const costPolicy = resolveNativeSessionHealthPolicy({ costWarnUsd: 10, costCriticalUsd: 50 });
  const warnCost = evaluateNativeSessionHealth({ costUsd: 12.4, now: NOW }, costPolicy);
  const warnPill = litText(
    renderSessionHealthBanner(
      {
        evaluation: warnCost,
        displayState: 'collapsed',
        canCompact: false,
        canStartHere: true,
      },
      NOOP_ACTIONS,
    ),
  );
  assert.match(warnPill, /data-testid="native-session-health-pill"/);
  assert.match(warnPill, /data-tone=warn/);
  assert.match(warnPill, /\$12\.40/);
});

test('renderHostSessionHealthBanner collapses critical on Dismiss, preserves focus, delegates handover draft, and lapses next turn', async () => {
  let updates = 0;
  const focused: string[] = [];
  const preparedDrafts: string[] = [];
  let startedNew = false;
  const host: SessionHealthBannerHost = {
    worker: undefined,
    fixedTarget: false,
    compact: false,
    canSend: true,
    dispatchCompact: async () => {},
    startNewSessionHere: () => {
      startedNew = true;
    },
    prepareUnsentDraft: (text: string) => {
      preparedDrafts.push(text);
    },
    key: (name: string) => name,
    requestUpdate: () => {
      updates += 1;
    },
    updateComplete: Promise.resolve(true),
    renderRoot: {
      querySelector: (selector: string) => ({
        focus: () => focused.push(selector),
      }),
    },
  };
  const session: NativeSessionInfo = {
    id: 'sess-1',
    generation: 'gen-1',
    hostPid: 100,
    runner: 'claude',
    nativeSessionId: 'ns-1',
    ownerPrincipalId: 'owner-1',
    executionNodeId: 'local',
    accountContextId: 'native-local:owner-1',
    cwd: '/tmp/repo',
    executable: 'claude',
    version: '1.0.0',
    model: 'claude-opus-4',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    turnCount: 4,
    journalBytes: 760 * MIB,
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
      contextCompaction: true,
    },
  };

  // Start expanded with critical 760 MB strip.
  const expanded = renderHostSessionHealthBanner(host, session, null);
  assert.match(litText(expanded), /data-testid="native-session-health-banner"/);
  assert.match(litText(expanded), /760 MB/);

  // Click Hand over -> delegates draft persistence to host.prepareUnsentDraft.
  litButtonClick(expanded, 'native-session-health-handover')?.();
  assert.equal(startedNew, true);
  assert.equal(preparedDrafts.length, 1);
  assert.match(preparedDrafts[0] ?? '', /# Session handover/);

  // Click Dismiss -> collapses critical alert into tappable red pill and focuses pill.
  const onDismiss = litButtonClick(expanded, 'native-session-health-dismiss');
  assert.ok(onDismiss);
  onDismiss();
  await host.updateComplete;
  assert.equal(updates, 1);
  assert.equal(focused.at(-1), '[data-testid="native-session-health-pill"]');

  const collapsed = renderHostSessionHealthBanner(host, session, null);
  assert.match(litText(collapsed), /data-testid="native-session-health-pill"/);
  assert.match(litText(collapsed), /data-tone=critical/);
  assert.match(litText(collapsed), /760 MB/);

  // Next turn lapses dismissal back to expanded.
  const nextTurn = renderHostSessionHealthBanner(host, { ...session, turnCount: 5 }, null);
  assert.match(litText(nextTurn), /data-testid="native-session-health-banner"/);

  // Tapping the collapsed pill re-expands on the same turn and restores focus to Dismiss.
  const onExpand = litButtonClick(collapsed, 'native-session-health-pill');
  assert.ok(onExpand);
  onExpand();
  await host.updateComplete;
  assert.equal(updates, 2);
  assert.equal(focused.at(-1), '[data-testid="native-session-health-dismiss"]');

  const reExpanded = renderHostSessionHealthBanner(host, session, null);
  assert.match(litText(reExpanded), /data-testid="native-session-health-banner"/);

  // Warn dismissed on same turn re-expands if context escalates to critical.
  const warnSession: NativeSessionInfo = { ...session, journalBytes: 60 * MIB };
  const warnExpanded = renderHostSessionHealthBanner(host, warnSession, null);
  litButtonClick(warnExpanded, 'native-session-health-dismiss')?.();
  const warnCollapsed = renderHostSessionHealthBanner(host, warnSession, null);
  assert.match(litText(warnCollapsed), /data-testid="native-session-health-pill"/);
  assert.match(litText(warnCollapsed), /data-tone=warn/);

  const escalated = renderHostSessionHealthBanner(
    host,
    warnSession,
    buildContextFillMetrics({
      usedTokens: 184_000,
      contextWindowTokens: 200_000,
      source: 'reported',
    }),
  );
  assert.match(litText(escalated), /data-testid="native-session-health-banner"/);
  assert.match(litText(escalated), /data-tone=critical/);
  assert.match(litText(escalated), /92% ctx/);
});
