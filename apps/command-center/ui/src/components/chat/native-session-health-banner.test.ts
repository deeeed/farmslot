import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeSessionInfo } from '@farmslot/protocol';
import { buildContextFillMetrics } from '@farmslot/protocol/client-cache';
import {
  evaluateNativeSessionHealth,
  explainNativeSessionHealth,
  type NativeSessionHealthEvaluation,
  resolveNativeSessionHealthPolicy,
} from '@farmslot/protocol/native-session-models';

import { litButtonClick, litText } from '../../testing/lit-text.js';

import {
  renderHostSessionHealthBanner,
  renderSessionHealthBanner,
  type SessionHealthBannerHost,
  type SessionHealthBannerModel,
} from './native-session-health-banner.js';

const MIB = 1024 * 1024;
const NOW = Date.parse('2026-12-19T00:00:00.000Z');
const NOOP_ACTIONS = {
  onCompact: () => {},
  onOpenDetails: () => {},
  onToggleDetails: () => {},
  onConfirmHandover: () => {},
  onSnooze: () => {},
  onClose: () => {},
};
const CAPABILITIES: NativeSessionInfo['capabilities'] = {
  modes: ['default'],
  streaming: true,
  tools: true,
  approvals: true,
  questions: true,
  interrupt: true,
  resume: true,
  contextCompaction: true,
};

function bannerModel(
  evaluation: NativeSessionHealthEvaluation,
  overrides: Partial<SessionHealthBannerModel> = {},
): SessionHealthBannerModel {
  if (evaluation.tone === 'ok') throw new Error('banner model needs a breached evaluation');
  return {
    evaluation,
    tone: evaluation.tone,
    displayState: 'expanded',
    description: 'description',
    explanation: explainNativeSessionHealth(evaluation, { capabilities: CAPABILITIES }, null, NOW),
    detailsOpen: false,
    canCompact: true,
    canStartHere: true,
    snoozed: false,
    ...overrides,
  };
}

function makeHost(log: { updates: number; focused: string[]; drafts: string[]; started: number }) {
  const host: SessionHealthBannerHost = {
    worker: undefined,
    fixedTarget: false,
    compact: false,
    canSend: true,
    dispatchCompact: async () => {},
    startNewSessionHere: () => {
      log.started += 1;
    },
    prepareUnsentDraft: (text: string) => {
      log.drafts.push(text);
    },
    key: (name: string) => name,
    requestUpdate: () => {
      log.updates += 1;
    },
    updateComplete: Promise.resolve(true),
    renderRoot: {
      querySelector: (selector: string) => ({
        focus: () => log.focused.push(selector),
      }),
    },
  };
  return host;
}

function makeSession(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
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
    capabilities: CAPABILITIES,
    ...overrides,
  };
}

test('renderSessionHealthBanner renders a single-line strip with Compact, Hand over and Snooze or Collapse', () => {
  const critical = evaluateNativeSessionHealth({ journalBytes: 760 * MIB, now: NOW });
  const criticalMarkup = litText(renderSessionHealthBanner(bannerModel(critical), NOOP_ACTIONS));
  assert.match(criticalMarkup, /data-testid="native-session-health-banner"/);
  assert.match(criticalMarkup, /data-tone=critical/);
  assert.match(criticalMarkup, /role=alert/);
  assert.match(criticalMarkup, /760 MB/);
  assert.match(criticalMarkup, /Session too large/);
  assert.match(criticalMarkup, /data-testid="native-session-health-summary"/);
  assert.match(criticalMarkup, /data-testid="native-session-health-compact"/);
  assert.match(criticalMarkup, /Hand over/);
  assert.match(criticalMarkup, /Collapse/);
  assert.doesNotMatch(criticalMarkup, /data-testid="native-session-health-details"/);

  const warn = evaluateNativeSessionHealth({ fillPercent: 74, now: NOW });
  const warnMarkup = litText(
    renderSessionHealthBanner(bannerModel(warn, { canCompact: false }), NOOP_ACTIONS),
  );
  assert.match(warnMarkup, /data-tone=warn/);
  assert.match(warnMarkup, /role=status/);
  assert.match(warnMarkup, /74% ctx/);
  assert.doesNotMatch(warnMarkup, /data-testid="native-session-health-compact"/);
  assert.match(warnMarkup, /Snooze/);
});

test('renderSessionHealthBanner renders the collapsed pill and the details panel copy and actions', () => {
  const costPolicy = resolveNativeSessionHealthPolicy({ costWarnUsd: 10, costCriticalUsd: 50 });
  const warnCost = evaluateNativeSessionHealth({ costUsd: 12.4, now: NOW }, costPolicy);
  const pill = litText(
    renderSessionHealthBanner(bannerModel(warnCost, { displayState: 'collapsed' }), NOOP_ACTIONS),
  );
  assert.match(pill, /data-testid="native-session-health-pill"/);
  assert.match(pill, /data-tone=warn/);
  assert.match(pill, /aria-expanded=false/);
  assert.match(pill, /\$12\.40/);
  assert.doesNotMatch(pill, /data-testid="native-session-health-banner"/);

  const open = litText(
    renderSessionHealthBanner(
      bannerModel(warnCost, { displayState: 'collapsed', detailsOpen: true, canStartHere: false }),
      NOOP_ACTIONS,
    ),
  );
  assert.match(open, /aria-expanded=true/);
  assert.match(open, /data-testid="native-session-health-details"/);
  assert.match(open, /Why this appeared/);
  assert.match(open, /What Hand over does/);
  assert.match(open, /This session stays open and keeps running/);
  assert.match(open, /Copy brief/);
  assert.match(open, /Compact context/);
  assert.match(open, /Snooze until critical/);

  const critical = evaluateNativeSessionHealth({ journalBytes: 760 * MIB, now: NOW });
  const criticalOpen = litText(
    renderSessionHealthBanner(bannerModel(critical, { detailsOpen: true }), NOOP_ACTIONS),
  );
  assert.match(criticalOpen, /Start new session with brief/);
  assert.match(criticalOpen, /Collapse to pill/);
  const snoozed = litText(
    renderSessionHealthBanner(
      bannerModel(critical, { displayState: 'collapsed', detailsOpen: true, snoozed: true }),
      NOOP_ACTIONS,
    ),
  );
  assert.doesNotMatch(snoozed, /data-testid="native-session-health-details-snooze"/);
});

test('a compacting session with only a journal warning starts as a quiet pill whose details explain compaction', () => {
  const log = { updates: 0, focused: [] as string[], drafts: [] as string[], started: 0 };
  const host = makeHost(log);
  const session = makeSession({ id: 'sess-quiet', journalBytes: 60 * MIB });
  const quiet = renderHostSessionHealthBanner(host, session, null);
  assert.match(litText(quiet), /data-testid="native-session-health-pill"/);
  assert.doesNotMatch(litText(quiet), /data-testid="native-session-health-banner"/);

  litButtonClick(quiet, 'native-session-health-pill')?.();
  const details = litText(renderHostSessionHealthBanner(host, session, null));
  assert.match(details, /data-testid="native-session-health-details"/);
  assert.match(details, /Compaction keeps prompt context lean/);
  assert.doesNotMatch(details, /re-sends/);
  assert.equal(log.started, 0);

  // Without compaction the same warning still expands.
  const plain = renderHostSessionHealthBanner(
    makeHost(log),
    makeSession({
      id: 'sess-plain',
      journalBytes: 60 * MIB,
      capabilities: { ...CAPABILITIES, contextCompaction: false },
    }),
    null,
  );
  assert.match(litText(plain), /data-testid="native-session-health-banner"/);
});

test('Hand over opens the details first; confirming there hands over, and a snooze lasts the session until critical', async () => {
  const log = { updates: 0, focused: [] as string[], drafts: [] as string[], started: 0 };
  const host = makeHost(log);
  const session = makeSession({ id: 'sess-flow', journalBytes: 60 * MIB, turnCount: 4 });
  const contextWarn = buildContextFillMetrics({
    usedTokens: 150_000,
    contextWindowTokens: 200_000,
    source: 'reported',
  });

  const expanded = renderHostSessionHealthBanner(host, session, contextWarn);
  assert.match(litText(expanded), /data-testid="native-session-health-banner"/);
  litButtonClick(expanded, 'native-session-health-handover')?.();
  await host.updateComplete;
  assert.equal(log.started, 0, 'Hand over must not start a session before confirmation');
  assert.equal(log.drafts.length, 0);
  assert.equal(log.focused.at(-1), '[data-testid="native-session-health-confirm-handover"]');

  const withDetails = renderHostSessionHealthBanner(host, session, contextWarn);
  assert.match(litText(withDetails), /data-testid="native-session-health-details"/);
  litButtonClick(withDetails, 'native-session-health-confirm-handover')?.();
  assert.equal(log.started, 1);
  assert.match(log.drafts[0] ?? '', /# Session handover/);
  assert.doesNotMatch(
    litText(renderHostSessionHealthBanner(host, session, contextWarn)),
    /data-testid="native-session-health-details"/,
  );

  // Snooze from the strip collapses to a pill and survives later turns and more growth.
  litButtonClick(
    renderHostSessionHealthBanner(host, session, contextWarn),
    'native-session-health-dismiss',
  )?.();
  await host.updateComplete;
  assert.equal(log.focused.at(-1), '[data-testid="native-session-health-pill"]');
  const later = renderHostSessionHealthBanner(
    host,
    { ...session, turnCount: 40, journalBytes: 120 * MIB },
    contextWarn,
  );
  assert.match(litText(later), /data-testid="native-session-health-pill"/);
  assert.match(litText(later), /data-tone=warn/);

  // Escalating to critical breaks the warn snooze.
  const escalated = renderHostSessionHealthBanner(
    host,
    { ...session, turnCount: 41 },
    buildContextFillMetrics({
      usedTokens: 184_000,
      contextWindowTokens: 200_000,
      source: 'reported',
    }),
  );
  assert.match(litText(escalated), /data-testid="native-session-health-banner"/);
  assert.match(litText(escalated), /data-tone=critical/);
  assert.match(litText(escalated), /92% ctx/);

  // Collapsing critical keeps a red pill for the rest of the session.
  litButtonClick(escalated, 'native-session-health-dismiss')?.();
  const criticalPill = renderHostSessionHealthBanner(
    host,
    { ...session, turnCount: 50, journalBytes: 200 * MIB },
    null,
  );
  assert.match(litText(criticalPill), /data-testid="native-session-health-pill"/);
  assert.match(litText(criticalPill), /data-tone=critical/);
});
