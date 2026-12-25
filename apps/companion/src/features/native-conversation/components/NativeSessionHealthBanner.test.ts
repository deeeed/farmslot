import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import React, { act, type ReactNode, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';

import type { NativeSessionInfo } from '@farmslot/protocol';
import { buildContextFillMetrics } from '@farmslot/protocol/client-cache';

import { bottomSheetStub } from '../../../components/bottom-sheet.fixtures';
import { installMinimalDom } from '../../../components/minimal-dom.fixtures';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  onPress?: () => void;
}

/** Props of the elements on screen, by testID. */
const shown = new Map<string, PrimitiveProps>();
function Primitive({ children, ...rest }: PrimitiveProps) {
  const { testID } = rest;
  useLayoutEffect(() => {
    if (!testID) return;
    shown.set(testID, rest);
    return () => void shown.delete(testID);
  });
  return React.createElement('div', {}, children);
}
const press = (testID: string, times = 1) =>
  act(async () => {
    const onPress = shown.get(testID)?.onPress;
    assert.ok(onPress, `${testID} is on screen`);
    for (let i = 0; i < times; i += 1) onPress();
    await setImmediate();
  });
/**
 * Wait for a rendered outcome. The clipboard module loads on press through a dynamic import,
 * which can take many ticks (Node 22 resolves it on the loader thread), so poll instead of
 * counting ticks. Each poll is its own `act` scope: React renders only when a scope ends.
 */
async function waitFor(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${label}`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
}
const isShown = (testID: string) => shown.has(testID);

mock.module('react-native', {
  namedExports: {
    Pressable: Primitive,
    StyleSheet: { create: (styles: unknown) => styles },
    Text: Primitive,
    View: Primitive,
  },
});
/** The last props the sheet rendered with, to finish its slide-out by hand. */
let lastSheet:
  | { visible: boolean; onCloseStart?: () => void; onClose?: () => void; onDismiss?: () => void }
  | undefined;
mock.module('../../../components/BottomSheet', {
  namedExports: bottomSheetStub(Primitive, (props) => (lastSheet = props)),
});
const dismissSheet = () =>
  act(async () => {
    assert.equal(lastSheet?.visible, false, 'the sheet has closed');
    lastSheet?.onDismiss?.();
    await setImmediate();
  });
const copied: string[] = [];
/** The next clipboard answer; a test may hold it to keep the copy in flight. */
let copyResult: () => Promise<boolean> = async () => true;
/** The answer of the last copy entered, set once the banner reaches the clipboard. */
let lastCopy: Promise<boolean> | undefined;
mock.module('expo-clipboard', {
  namedExports: {
    setStringAsync: (text: string) => {
      copied.push(text);
      lastCopy = copyResult();
      return lastCopy;
    },
  },
});

const MIB = 1024 * 1024;

function makeSession(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: 'sess-health-ui',
    generation: 'gen-1',
    hostPid: 100,
    runner: 'claude',
    nativeSessionId: 'ns-1',
    ownerPrincipalId: 'owner-1',
    executionNodeId: 'local',
    accountContextId: 'native-local:owner-1',
    cwd: '/tmp/workspace',
    executable: 'claude',
    version: '1.0.0',
    model: 'claude-opus-4',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    turnCount: 8,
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
    ...overrides,
  };
}

const fill = (percent: number) =>
  buildContextFillMetrics({
    usedTokens: percent * 2_000,
    contextWindowTokens: 200_000,
    source: 'reported',
  });

async function mountBanner(
  session: NativeSessionInfo,
  onNewSessionHere: () => void,
  contextFill: ReturnType<typeof fill> | null = null,
  onRollOver?: () => void,
) {
  const { NativeSessionHealthBanner } = await import('./NativeSessionHealthBanner');
  const { container, restore } = installMinimalDom();
  const root = createRoot(container);
  const render = (next: NativeSessionInfo) =>
    act(async () =>
      root.render(
        React.createElement(NativeSessionHealthBanner, {
          session: next,
          contextFill,
          onCompact: () => {},
          onNewSessionHere,
          onRollOver,
        }),
      ),
    );
  await render(session);
  return {
    render,
    text: () => container.textContent ?? '',
    close: async () => {
      await act(async () => root.unmount());
      restore();
    },
  };
}

test('a quiet pill opens the sheet, which explains compaction and a non-destructive handover', async () => {
  let started = 0;
  copied.length = 0;
  const banner = await mountBanner(
    makeSession({ id: 'sess-quiet', journalBytes: 600 * MIB }),
    () => (started += 1),
  );
  assert.equal(isShown('companion-native-session-health-pill'), true);
  assert.equal(isShown('companion-native-session-health-banner'), false);

  await press('companion-native-session-health-pill');
  assert.equal(isShown('companion-native-session-health-sheet'), true);
  assert.match(banner.text(), /Why this appeared/);
  assert.match(banner.text(), /Compaction keeps prompt context lean/);
  assert.match(banner.text(), /This session stays open and keeps running/);
  assert.doesNotMatch(banner.text(), /re-sends/);
  assert.match(banner.text(), /Snooze until critical/);
  assert.deepEqual([started, copied.length], [0, 0]);
  await banner.close();
});

test('Copy handover brief opens the sheet first; confirming copies once and launches after the sheet is gone', async () => {
  let started = 0;
  copied.length = 0;
  const banner = await mountBanner(
    makeSession({ id: 'sess-critical', journalBytes: 3072 * MIB }),
    () => (started += 1),
  );
  assert.equal(isShown('companion-native-session-health-banner'), true);
  assert.match(banner.text(), /Copy handover brief/);

  for (const entry of [
    'companion-native-session-health-summary',
    'companion-native-session-health-handover',
  ]) {
    await press(entry);
    assert.equal(isShown('companion-native-session-health-sheet'), true, entry);
    assert.deepEqual([started, copied.length], [0, 0], entry);
    await press('companion-native-session-health-sheet-close');
  }
  await press('companion-native-session-health-handover');
  assert.match(banner.text(), /Copy brief & start new session/);
  assert.match(
    banner.text(),
    /Copies the brief to the clipboard and opens a fresh session launcher/,
  );
  assert.match(banner.text(), /Collapse to pill/);

  // A double tap copies once; the launcher waits for the sheet to finish closing.
  await press('companion-native-session-health-confirm', 2);
  await waitFor(() => !isShown('companion-native-session-health-sheet'), 'the sheet to close');
  assert.equal(copied.length, 1);
  assert.match(copied[0] ?? '', /# Session handover/);
  assert.equal(isShown('companion-native-session-health-sheet'), false);
  assert.equal(started, 0, 'the launcher must not open under the closing sheet');
  await dismissSheet();
  assert.equal(started, 1);
  await banner.close();
});

test('a failed copy keeps the sheet with a retry, and closing during a copy cancels the launch', async () => {
  let started = 0;
  const banner = await mountBanner(
    makeSession({ id: 'sess-copy-fail', journalBytes: 3072 * MIB }),
    () => (started += 1),
  );
  copyResult = async () => false;
  await press('companion-native-session-health-handover');
  await press('companion-native-session-health-confirm');
  await waitFor(() => /Copy failed\. Retry/.test(banner.text()), 'the retry prompt');
  assert.equal(isShown('companion-native-session-health-sheet'), true);

  let release: (copied: boolean) => void = () => {};
  copyResult = () => new Promise<boolean>((resolve) => (release = resolve));
  const copiesBefore = copied.length;
  await press('companion-native-session-health-confirm');
  await waitFor(() => copied.length === copiesBefore + 1, 'the copy to reach the clipboard');
  // The user starts a close; the copy lands during the slide-out, before the sheet's onClose.
  await act(async () => {
    lastSheet?.onCloseStart?.();
    release(true);
    await lastCopy;
    // The banner's handler runs in the microtasks after the answer; let them drain.
    await setImmediate();
  });
  // Like `BottomSheet`, the slide-out reports `onClose` only if the sheet is still visible.
  await act(async () => {
    if (lastSheet?.visible) lastSheet.onClose?.();
  });
  await dismissSheet();
  assert.equal(started, 0, 'closing the sheet cancels the handover in flight');
  copyResult = async () => true;
  await banner.close();
});

test('a session that recovers drops a pending launch, so a later close never launches', async () => {
  let started = 0;
  const session = makeSession({ id: 'sess-recover', journalBytes: 3072 * MIB });
  const banner = await mountBanner(session, () => (started += 1));
  await press('companion-native-session-health-handover');
  await press('companion-native-session-health-confirm');
  await waitFor(() => !isShown('companion-native-session-health-sheet'), 'the sheet to close');
  // Health recovers before the sheet reports it is gone, then degrades again.
  await banner.render({ ...session, journalBytes: MIB });
  assert.equal(isShown('companion-native-session-health-banner'), false);
  await banner.render(session);
  // A fresh handover after the recovery copies again and launches exactly once.
  const copiesBefore = copied.length;
  await press('companion-native-session-health-handover');
  await press('companion-native-session-health-confirm');
  await waitFor(() => !isShown('companion-native-session-health-sheet'), 'the sheet to close');
  assert.equal(copied.length, copiesBefore + 1);
  assert.equal(started, 0);
  await dismissSheet();
  assert.equal(started, 1);
  await banner.close();
});

test('switching sessions drops the open sheet', async () => {
  const a = makeSession({ id: 'sess-switch-a', journalBytes: 3072 * MIB });
  const banner = await mountBanner(a, () => {});
  await press('companion-native-session-health-handover');
  assert.equal(isShown('companion-native-session-health-sheet'), true);
  await banner.render({ ...a, id: 'sess-switch-b' });
  assert.equal(isShown('companion-native-session-health-sheet'), false);
  assert.equal(isShown('companion-native-session-health-banner'), true);
  await banner.close();
});

test('a long, costly session with healthy context and log renders nothing at all', async () => {
  const banner = await mountBanner(
    makeSession({
      id: 'sess-old',
      runner: 'antigravity',
      journalBytes: 61 * MIB,
      liveUsage: {
        sessionKey: 'usage',
        runner: 'antigravity',
        final: false,
        available: true,
        observedAt: new Date().toISOString(),
        costUsd: 250,
      },
      startedAt: new Date(Date.now() - 100 * 3_600_000).toISOString(),
      capabilities: { ...makeSession().capabilities, contextCompaction: false },
    }),
    () => {},
    fill(13),
    () => {},
  );
  assert.equal(banner.text(), '');
  assert.equal(shown.size, 0);
  await banner.close();
});

test('only a critical pill has the rollover beside it; a quiet one offers it in the sheet, once closed', async () => {
  const rollover = 'companion-native-session-rollover-open';
  const inSheet = 'companion-native-session-health-sheet-rollover';
  let rolled = 0;
  const session = makeSession({ id: 'sess-pill', journalBytes: 600 * MIB });
  const banner = await mountBanner(
    session,
    () => {},
    null,
    () => (rolled += 1),
  );
  assert.equal(isShown('companion-native-session-health-pill'), true);
  assert.equal(isShown(rollover), false);
  await press('companion-native-session-health-pill');
  await press(inSheet);
  assert.equal(rolled, 0, 'its sheet must not open under the closing one');
  await dismissSheet();
  assert.equal(rolled, 1);

  await banner.render({ ...session, journalBytes: 3072 * MIB });
  assert.equal(isShown(rollover), true);
  await press('companion-native-session-health-dismiss');
  assert.equal(isShown('companion-native-session-health-pill'), true);
  assert.equal(isShown(rollover), true);
  await press('companion-native-session-health-pill');
  assert.equal(isShown(inSheet), false);
  await banner.close();
});

test('snoozing a warning keeps the pill on later turns until the session turns critical', async () => {
  const session = makeSession({
    id: 'sess-snooze',
    journalBytes: 600 * MIB,
    capabilities: { ...makeSession().capabilities, contextCompaction: false },
  });
  const banner = await mountBanner(session, () => {}, fill(75));
  assert.equal(isShown('companion-native-session-health-banner'), true);

  await press('companion-native-session-health-dismiss');
  assert.equal(isShown('companion-native-session-health-pill'), true);
  await banner.render({ ...session, turnCount: 30, journalBytes: 1000 * MIB });
  assert.equal(isShown('companion-native-session-health-pill'), true);

  await banner.render({ ...session, turnCount: 31, journalBytes: 3072 * MIB });
  assert.equal(isShown('companion-native-session-health-banner'), true);
  await banner.close();
});
