import assert from 'node:assert/strict';
import test from 'node:test';

import { html, nothing } from 'lit';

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
  onRollOver: () => {},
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
    explanation: explainNativeSessionHealth(evaluation, { capabilities: CAPABILITIES }, null, {
      now: NOW,
    }),
    detailsOpen: false,
    canCompact: true,
    canStartHere: true,
    snoozed: false,
    copyFailed: false,
    ...overrides,
  };
}

interface HostLog {
  updates: number;
  focused: string[];
  drafts: string[];
  started: number;
  compacts: number;
}

function newLog(): HostLog {
  return { updates: 0, focused: [], drafts: [], started: 0, compacts: 0 };
}

interface HostOptions {
  fixedTarget?: boolean;
  /** Whether the next render shows the control; every control by default. */
  present?: (selector: string) => boolean;
}

function makeHost(log: HostLog, options: HostOptions = {}) {
  const host: SessionHealthBannerHost = {
    worker: undefined,
    fixedTarget: options.fixedTarget ?? false,
    compact: false,
    canSend: true,
    dispatchCompact: async () => {
      log.compacts += 1;
    },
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
      querySelector: (selector: string) =>
        (options.present?.(selector) ?? true) ? { focus: () => log.focused.push(selector) } : null,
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

test('renderSessionHealthBanner renders a single-line strip with Compact, Copy handover brief and Snooze or Collapse', () => {
  const critical = evaluateNativeSessionHealth({ journalBytes: 3072 * MIB, now: NOW });
  const criticalMarkup = litText(renderSessionHealthBanner(bannerModel(critical), NOOP_ACTIONS));
  assert.match(criticalMarkup, /data-testid="native-session-health-banner"/);
  assert.match(criticalMarkup, /data-tone=critical/);
  assert.match(criticalMarkup, /role=alert/);
  assert.match(criticalMarkup, /3\.0 GB/);
  assert.match(criticalMarkup, /Large session log/);
  assert.match(criticalMarkup, /data-testid="native-session-health-summary"/);
  assert.match(criticalMarkup, /data-testid="native-session-health-compact"/);
  assert.match(criticalMarkup, /Copy handover brief/);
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
  assert.match(open, /What the handover brief does/);
  assert.match(open, /This session stays open and keeps running/);
  assert.match(open, /Copy brief/);
  assert.match(open, /Compact context/);
  assert.match(open, /Snooze until critical/);

  const critical = evaluateNativeSessionHealth({ journalBytes: 3072 * MIB, now: NOW });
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
  const log = newLog();
  const host = makeHost(log);
  const session = makeSession({ id: 'sess-quiet', journalBytes: 600 * MIB });
  const quiet = renderHostSessionHealthBanner(host, session, null);
  assert.match(litText(quiet), /data-testid="native-session-health-pill"/);
  assert.doesNotMatch(litText(quiet), /data-testid="native-session-health-banner"/);

  litButtonClick(quiet, 'native-session-health-pill')?.();
  const details = litText(renderHostSessionHealthBanner(host, session, null));
  assert.match(details, /data-testid="native-session-health-details"/);
  assert.match(details, /Compaction keeps prompt context lean/);
  assert.doesNotMatch(details, /re-sends/);
  assert.equal(log.started, 0);

  // Without compaction the same warning is as quiet.
  const plain = renderHostSessionHealthBanner(
    makeHost(log),
    makeSession({
      id: 'sess-plain',
      journalBytes: 600 * MIB,
      capabilities: { ...CAPABILITIES, contextCompaction: false },
    }),
    null,
  );
  assert.match(litText(plain), /data-testid="native-session-health-pill"/);
  assert.doesNotMatch(litText(plain), /data-testid="native-session-health-banner"/);
});

test('age and spend alone render nothing on any runner while context and the log are healthy', () => {
  const healthy = buildContextFillMetrics({
    usedTokens: 26_000,
    contextWindowTokens: 200_000,
    source: 'reported',
  });
  for (const runner of ['antigravity', 'codex', 'pi', 'claude'])
    for (const [hours, costUsd] of [
      [34, 0],
      [72, 0],
      [1, 50],
      [1, 200],
    ] as const) {
      const session = makeSession({
        id: `sess-old-${runner}`,
        runner,
        journalBytes: 61 * MIB,
        liveUsage: {
          sessionKey: 'usage',
          runner: runner,
          final: false,
          available: true,
          observedAt: new Date().toISOString(),
          costUsd,
        },
        startedAt: new Date(Date.now() - hours * 3_600_000).toISOString(),
        capabilities: { ...CAPABILITIES, contextCompaction: runner === 'claude' },
      });
      assert.equal(
        renderHostSessionHealthBanner(makeHost(newLog()), session, healthy, () => html`Replace`),
        nothing,
        `${runner} ${hours}h $${costUsd}`,
      );
    }
});

test('Copy handover brief opens the details first; confirming there hands over, and a snooze lasts the session until critical', async () => {
  const log = newLog();
  const host = makeHost(log);
  const session = makeSession({ id: 'sess-flow', journalBytes: 600 * MIB, turnCount: 4 });
  const contextWarn = buildContextFillMetrics({
    usedTokens: 150_000,
    contextWindowTokens: 200_000,
    source: 'reported',
  });

  const expanded = renderHostSessionHealthBanner(host, session, contextWarn);
  assert.match(litText(expanded), /data-testid="native-session-health-banner"/);
  litButtonClick(expanded, 'native-session-health-handover')?.();
  await host.updateComplete;
  assert.equal(log.started, 0, 'Copy handover brief must not start a session before confirmation');
  assert.equal(log.drafts.length, 0);
  assert.equal(log.focused.at(-1), '[data-testid="native-session-health-details"]');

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
    { ...session, turnCount: 40, journalBytes: 1200 * MIB },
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
    { ...session, turnCount: 50, journalBytes: 3072 * MIB },
    null,
  );
  assert.match(litText(criticalPill), /data-testid="native-session-health-pill"/);
  assert.match(litText(criticalPill), /data-tone=critical/);
});

test('every entry point opens the details with no side effect until the user confirms', async () => {
  const session = makeSession({ id: 'sess-entry', journalBytes: 3072 * MIB });
  for (const entry of ['native-session-health-summary', 'native-session-health-handover']) {
    const log = newLog();
    const host = makeHost(log);
    litButtonClick(renderHostSessionHealthBanner(host, session, null), entry)?.();
    await host.updateComplete;
    const open = renderHostSessionHealthBanner(host, session, null);
    assert.match(litText(open), /data-testid="native-session-health-details"/, entry);
    assert.deepEqual([log.started, log.drafts.length, log.compacts], [0, 0, 0], entry);
    assert.equal(log.focused.at(-1), '[data-testid="native-session-health-details"]', entry);
  }
  const quiet = makeSession({ id: 'sess-entry-pill', journalBytes: 600 * MIB });
  const log = newLog();
  const host = makeHost(log);
  litButtonClick(
    renderHostSessionHealthBanner(host, quiet, null),
    'native-session-health-pill',
  )?.();
  assert.match(
    litText(renderHostSessionHealthBanner(host, quiet, null)),
    /data-testid="native-session-health-details"/,
  );
  assert.deepEqual([log.started, log.drafts.length, log.compacts], [0, 0, 0]);
});

test('copy-only handover keeps the panel open with a retry when the copy fails, then closes on success', async () => {
  const log = newLog();
  const host = makeHost(log, { fixedTarget: true });
  const session = makeSession({ id: 'sess-copy', journalBytes: 3072 * MIB });
  litButtonClick(
    renderHostSessionHealthBanner(host, session, null),
    'native-session-health-handover',
  )?.();
  const open = renderHostSessionHealthBanner(host, session, null);
  assert.match(litText(open), /Copies the brief to the clipboard\. Start a fresh session/);
  assert.doesNotMatch(litText(open), /with the brief as its first message/);

  // Plain node has no clipboard, so the copy fails and the panel offers a retry.
  litButtonClick(open, 'native-session-health-confirm-handover')?.();
  await new Promise((resolve) => setImmediate(resolve));
  const failed = renderHostSessionHealthBanner(host, session, null);
  assert.match(litText(failed), /data-testid="native-session-health-details"/);
  assert.match(litText(failed), /Copy failed\. Retry/);
  assert.equal(log.started, 0);

  const copied: string[] = [];
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text: string) => void copied.push(text) },
  });
  try {
    litButtonClick(failed, 'native-session-health-confirm-handover')?.();
    await new Promise((resolve) => setImmediate(resolve));
    await host.updateComplete;
  } finally {
    Reflect.deleteProperty(globalThis.navigator, 'clipboard');
  }
  assert.match(copied[0] ?? '', /# Session handover/);
  const closed = renderHostSessionHealthBanner(host, session, null);
  assert.doesNotMatch(litText(closed), /data-testid="native-session-health-details"/);
  assert.equal(log.focused.at(-1), '[data-testid="native-session-health-summary"]');
});

test('an open panel belongs to its session: switching away and back, or recovering, closes it', () => {
  const host = makeHost(newLog());
  const a = makeSession({ id: 'sess-a', journalBytes: 3072 * MIB });
  const b = makeSession({ id: 'sess-b', journalBytes: 3072 * MIB });
  litButtonClick(
    renderHostSessionHealthBanner(host, a, null),
    'native-session-health-handover',
  )?.();
  assert.match(
    litText(renderHostSessionHealthBanner(host, a, null)),
    /data-testid="native-session-health-details"/,
  );
  assert.doesNotMatch(
    litText(renderHostSessionHealthBanner(host, b, null)),
    /data-testid="native-session-health-details"/,
  );
  assert.doesNotMatch(
    litText(renderHostSessionHealthBanner(host, a, null)),
    /data-testid="native-session-health-details"/,
  );

  litButtonClick(
    renderHostSessionHealthBanner(host, a, null),
    'native-session-health-handover',
  )?.();
  assert.equal(renderHostSessionHealthBanner(host, { ...a, journalBytes: MIB }, null), nothing);
  assert.doesNotMatch(
    litText(renderHostSessionHealthBanner(host, a, null)),
    /data-testid="native-session-health-details"/,
  );
});

/** A clipboard whose writes stay in flight until the test settles them. */
function holdClipboard() {
  const writes: Array<{ text: string; settle: (ok: boolean) => void }> = [];
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: (text: string) =>
        new Promise<void>((resolve, reject) =>
          writes.push({ text, settle: (ok) => (ok ? resolve() : reject(new Error('denied'))) }),
        ),
    },
  });
  return {
    writes,
    restore: () => Reflect.deleteProperty(globalThis.navigator, 'clipboard'),
  };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('a copy result lands only on the panel it started from, and a copy in flight ignores repeats', async () => {
  const clipboard = holdClipboard();
  try {
    const host = makeHost(newLog(), { fixedTarget: true });
    const a = makeSession({ id: 'sess-late', journalBytes: 3072 * MIB });
    const open = () => {
      litButtonClick(
        renderHostSessionHealthBanner(host, a, null),
        'native-session-health-handover',
      )?.();
      return renderHostSessionHealthBanner(host, a, null);
    };
    const detailsShown = () =>
      /data-testid="native-session-health-details"/.test(
        litText(renderHostSessionHealthBanner(host, a, null)),
      );

    // A repeat press while copying starts no second copy.
    const panel = open();
    litButtonClick(panel, 'native-session-health-confirm-handover')?.();
    litButtonClick(
      renderHostSessionHealthBanner(host, a, null),
      'native-session-health-confirm-handover',
    )?.();
    assert.equal(clipboard.writes.length, 1);

    // Closed, then the copy fails: the panel stays closed.
    litButtonClick(
      renderHostSessionHealthBanner(host, a, null),
      'native-session-health-details-close',
    )?.();
    clipboard.writes[0]?.settle(false);
    await tick();
    assert.equal(detailsShown(), false);

    // Reopened after a copy started from an earlier panel: that late success leaves it open.
    litButtonClick(open(), 'native-session-health-confirm-handover')?.();
    litButtonClick(
      renderHostSessionHealthBanner(host, a, null),
      'native-session-health-details-close',
    )?.();
    open();
    clipboard.writes[1]?.settle(true);
    await tick();
    assert.equal(detailsShown(), true);
  } finally {
    clipboard.restore();
  }
});

test('closing the panel returns focus to whichever trigger survives, including after escalation and Compact', async () => {
  const clipboard = holdClipboard();
  try {
    const log = newLog();
    let rendered = '';
    const host = makeHost(log, {
      fixedTarget: true,
      present: (selector) => rendered.includes(selector.replace(/^\[|\]$/g, '')),
    });
    const render = (session: NativeSessionInfo) => {
      const result = renderHostSessionHealthBanner(host, session, null);
      rendered = litText(result);
      return result;
    };
    // A copy starts from the quiet pill's panel; the session escalates to the strip before it lands.
    const quiet = makeSession({ id: 'sess-focus', journalBytes: 600 * MIB });
    litButtonClick(render(quiet), 'native-session-health-pill')?.();
    litButtonClick(render(quiet), 'native-session-health-confirm-handover')?.();
    const escalated = { ...quiet, journalBytes: 3072 * MIB };
    render(escalated);
    clipboard.writes[0]?.settle(true);
    await tick();
    render(escalated);
    await host.updateComplete;
    assert.doesNotMatch(rendered, /data-testid="native-session-health-details"/);
    assert.equal(log.focused.at(-1), '[data-testid="native-session-health-summary"]');

    litButtonClick(render(escalated), 'native-session-health-summary')?.();
    const opened = render(escalated);
    await host.updateComplete;
    assert.match(
      litText(opened),
      /\.session-health-details:focus-visible \{\s*outline: 2px solid/,
      'keyboard focus on the panel stays visible',
    );
    log.focused.length = 0;
    litButtonClick(opened, 'native-session-health-details-compact')?.();
    render(escalated);
    await host.updateComplete;
    assert.equal(log.compacts, 1);
    assert.deepEqual(log.focused, ['[data-testid="native-session-health-summary"]']);

    // A repeat Copy handover brief while a copy is in flight keeps that copy and starts no second one.
    litButtonClick(render(escalated), 'native-session-health-handover')?.();
    const confirm = litButtonClick(render(escalated), 'native-session-health-confirm-handover');
    assert.ok(confirm, 'the panel is open');
    confirm();
    litButtonClick(render(escalated), 'native-session-health-handover')?.();
    litButtonClick(render(escalated), 'native-session-health-confirm-handover')?.();
    assert.equal(clipboard.writes.length, 2);
  } finally {
    clipboard.restore();
  }
});
