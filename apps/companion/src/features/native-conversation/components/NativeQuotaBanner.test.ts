import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import React, { act, type ReactNode, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';

import { Methods, type NativeSessionInfo } from '@farmslot/protocol';

import { installMinimalDom } from '../../../components/minimal-dom.fixtures';

import type { NativeQuotaBannerProps } from './NativeQuotaBanner';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  disabled?: boolean;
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
mock.module('react-native', {
  namedExports: {
    Pressable: Primitive,
    StyleSheet: { create: (styles: unknown) => styles },
    Text: Primitive,
    View: Primitive,
  },
});
const requests: [string, unknown][] = [];
const client = {
  request: async (method: string, params: unknown) => {
    requests.push([method, params]);
    return {};
  },
};
const profile = { runner: 'codex', state: 'active', accountContextId: 'ctx-work' };
const profiles = [
  { ...profile, id: 'work', scope: 'work' },
  { ...profile, id: 'other-runner', runner: 'claude' },
  { ...profile, id: 'removed', state: 'removed' },
];
mock.module('../../../hooks/useResourceQuery', {
  namedExports: { useResourceQuery: (query?: object) => (query ? { data: { profiles } } : {}) },
});
mock.module('../../../lib/resource-cache', {
  namedExports: { getResourceNativeOwnerId: () => 'owner' },
});
mock.module('../../../store/connection', {
  namedExports: {
    useConnectionStore: (select: (state: { client: typeof client }) => unknown) =>
      select({ client }),
  },
});

const id = (name: string) => `companion-native-quota-${name}`;
const press = (name: string) =>
  act(async () => {
    const target = shown.get(id(name));
    assert.ok(target?.onPress && !target.disabled, `${name} can be pressed`);
    target.onPress();
    await setImmediate();
  });

const session = {
  id: 's1',
  runner: 'codex',
  executionNodeId: 'mini',
  accountContextId: 'ctx-default',
} as NativeSessionInfo;
const stop = {
  failedCommandId: 'c1',
  accountRef: 'acct_1',
  resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
};

test('the banner resumes at the reset, cancels, switches the account and dismisses one stop', async () => {
  const { NativeQuotaBanner } = await import('./NativeQuotaBanner');
  const { container, restore } = installMinimalDom();
  const root = createRoot(container);
  const calls: string[] = [];
  const show = (watches: Partial<NativeQuotaBannerProps['watches']>, target = session) =>
    act(async () =>
      root.render(
        React.createElement(NativeQuotaBanner, {
          session: target,
          watches: {
            watches: [],
            error: '',
            cancellingId: null,
            cancel: (watchId) => calls.push(`cancel ${watchId}`),
            resumeAtReset: (failed) => calls.push(`resume ${failed}`),
            ...watches,
          },
        }),
      ),
    );
  try {
    await show({});
    assert.equal(shown.has(id('banner')), false, 'no banner without a limit');
    await show({ quotaStop: stop }, { ...session, workerManaged: true });
    assert.equal(shown.has(id('banner')), false, 'no banner for a task worker');

    await show({ quotaStop: stop });
    assert.match(container.textContent ?? '', /Usage limit reached · Resets at/);
    await press('resume');
    const watch = {
      id: 'w1',
      sessionId: 's1',
      executionNodeId: 'mini',
      state: 'active' as const,
      spec: { kind: 'quota' as const, ...stop, attempt: 0 },
      ticks: 0,
      nextFireAt: stop.resetsAt,
      createdAt: stop.resetsAt,
      updatedAt: stop.resetsAt,
    };
    await show({ quotaStop: stop, watches: [watch] });
    assert.equal(shown.has(id('resume')), false);
    await press('cancel');
    assert.deepEqual(calls, ['resume c1', 'cancel w1']);

    await press('switch');
    assert.deepEqual(
      [...shown.keys()].filter((key) => key.startsWith(id('account-'))),
      [id('account-work')],
      'only other active accounts of this runner',
    );
    await press('account-work');
    assert.deepEqual(requests.at(-1), [
      Methods.NATIVE_SESSION_SWITCH_PROFILE,
      {
        sessionId: 's1',
        executionNodeId: 'mini',
        profileId: 'work',
        accountContextId: 'ctx-work',
      },
    ]);

    await press('dismiss');
    assert.equal(shown.has(id('banner')), false);
    await show({ quotaStop: { ...stop, failedCommandId: 'c2' } });
    assert.equal(shown.has(id('banner')), true, 'a later stop shows again');
  } finally {
    await act(async () => root.unmount());
    restore();
  }
});
