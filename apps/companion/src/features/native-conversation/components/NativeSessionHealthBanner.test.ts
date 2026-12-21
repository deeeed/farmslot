import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import React, { act, type ReactNode, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';

import type { NativeSessionInfo } from '@farmslot/protocol';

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
const press = (testID: string) =>
  act(async () => {
    const onPress = shown.get(testID)?.onPress;
    assert.ok(onPress, `${testID} is on screen`);
    onPress();
    // The clipboard module loads on press; let its promise chain settle.
    await setImmediate();
    await setImmediate();
  });
const isShown = (testID: string) => shown.has(testID);

mock.module('react-native', {
  namedExports: {
    Pressable: Primitive,
    StyleSheet: { create: (styles: unknown) => styles },
    Text: Primitive,
    View: Primitive,
  },
});
mock.module('../../../components/BottomSheet', { namedExports: bottomSheetStub(Primitive) });
const copied: string[] = [];
mock.module('expo-clipboard', {
  namedExports: {
    setStringAsync: async (text: string) => {
      copied.push(text);
      return true;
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

async function mountBanner(session: NativeSessionInfo, onNewSessionHere: () => void) {
  const { NativeSessionHealthBanner } = await import('./NativeSessionHealthBanner');
  const { container, restore } = installMinimalDom();
  const root = createRoot(container);
  const render = (next: NativeSessionInfo) =>
    act(async () =>
      root.render(
        React.createElement(NativeSessionHealthBanner, {
          session: next,
          contextFill: null,
          onCompact: () => {},
          onNewSessionHere,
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
  const banner = await mountBanner(
    makeSession({ id: 'sess-quiet', journalBytes: 60 * MIB }),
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
  assert.equal(started, 0);
  await banner.close();
});

test('Hand over opens the sheet first; confirming copies the brief and starts the new session', async () => {
  let started = 0;
  copied.length = 0;
  const banner = await mountBanner(
    makeSession({ id: 'sess-critical', journalBytes: 760 * MIB }),
    () => (started += 1),
  );
  assert.equal(isShown('companion-native-session-health-banner'), true);

  await press('companion-native-session-health-handover');
  assert.equal(started, 0, 'Hand over must not start a session before confirmation');
  assert.equal(copied.length, 0);
  assert.equal(isShown('companion-native-session-health-sheet'), true);
  assert.match(banner.text(), /Copy brief & start new session/);
  assert.match(banner.text(), /Collapse to pill/);

  await press('companion-native-session-health-confirm');
  assert.equal(started, 1);
  assert.match(copied[0] ?? '', /# Session handover/);
  assert.equal(isShown('companion-native-session-health-sheet'), false);
  await banner.close();
});

test('snoozing a warning keeps the pill on later turns until the session turns critical', async () => {
  const session = makeSession({
    id: 'sess-snooze',
    journalBytes: 60 * MIB,
    capabilities: { ...makeSession().capabilities, contextCompaction: false },
  });
  const banner = await mountBanner(session, () => {});
  assert.equal(isShown('companion-native-session-health-banner'), true);

  await press('companion-native-session-health-dismiss');
  assert.equal(isShown('companion-native-session-health-pill'), true);
  await banner.render({ ...session, turnCount: 30, journalBytes: 100 * MIB });
  assert.equal(isShown('companion-native-session-health-pill'), true);

  await banner.render({ ...session, turnCount: 31, journalBytes: 200 * MIB });
  assert.equal(isShown('companion-native-session-health-banner'), true);
  await banner.close();
});
