import assert from 'node:assert/strict';
import test from 'node:test';

import type { ProviderUsageWindow } from '../src/contracts/provider-usage-windows.js';
import {
  nativeQuotaReadKey,
  resolveNativeQuotaBanner,
} from '../src/native-session-models/quota-banner.js';
import { DEFAULT_OPERATOR_UI_PREFERENCES } from '../src/operator-prefs.js';
import { nativeQuotaRecovered, nativeQuotaSpentUntil } from '../src/rpc/native-session-quota.js';

const NOW = Date.parse('2026-08-01T10:00:00.000Z');
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const usage = (
  id: string,
  remainingPercent: number,
  minutes: number,
  group?: string,
): ProviderUsageWindow => ({
  id,
  label: id,
  usedPercent: 100 - remainingPercent,
  remainingPercent,
  resetsAt: at(minutes),
  windowMinutes: 300,
  ...(group ? { group } : {}),
});

test('a stop waits for the latest reset among spent windows, in the model pool only', () => {
  const windows = [usage('5h', 0, 30), usage('weekly', 0, 600), usage('other', 40, 900)];
  assert.equal(nativeQuotaSpentUntil({ windows }, undefined, NOW), at(600));
  // Allowed by the provider: the turn failed for another reason, whatever the windows say.
  assert.equal(
    nativeQuotaSpentUntil({ windows, ordinaryUsageAllowed: true }, undefined, NOW),
    null,
  );
  const pools = [usage('a', 0, 30, 'Gemini'), usage('b', 0, 90, 'Claude')];
  assert.equal(nativeQuotaSpentUntil({ windows: pools }, 'Gemini', NOW), at(30));
});

test("a provider's permission alone decides recovery; without one the reset or free windows do", () => {
  const free = [usage('5h', 100, 300)];
  const past = { resetsAt: at(-5) };
  for (const ordinaryUsageAllowed of [false, null])
    assert.equal(nativeQuotaRecovered({ windows: free, ordinaryUsageAllowed }, past, NOW), false);
  const spent = [usage('5h', 0, 30)];
  const future = { resetsAt: at(30) };
  assert.equal(
    nativeQuotaRecovered({ windows: spent, ordinaryUsageAllowed: true }, future, NOW),
    true,
  );
  assert.equal(nativeQuotaRecovered({ windows: spent }, future, NOW), false);
  assert.equal(nativeQuotaRecovered({ windows: [] }, future, NOW), false);
  assert.equal(nativeQuotaRecovered({ windows: free }, future, NOW), true);
  assert.equal(nativeQuotaRecovered({ windows: [] }, past, NOW), true);
});

test('the banner offers a resume, then shows the wait, the retry and the stop', () => {
  const stop = { failedCommandId: 'c1', accountRef: 'acct_1', resetsAt: at(30) };
  const model = (extra: object) =>
    resolveNativeQuotaBanner({ stop, watches: [], nowMs: NOW, locale: 'en-GB', ...extra });
  assert.equal(model({})?.canResume, true);
  assert.equal(model({ dismissedCommandId: 'c1' }), undefined);
  assert.equal(model({ dismissedCommandId: 'an older one' })?.failedCommandId, 'c1');
  assert.equal(model({ stop: undefined }), undefined);
  const watch = (attempt: number, state = 'active') => ({
    id: 'w1',
    sessionId: 's1',
    executionNodeId: 'local',
    state,
    spec: { kind: 'quota', ...stop, attempt },
    nextFireAt: at(31),
    createdAt: at(0),
    updatedAt: at(0),
  });
  const waiting = model({ watches: [watch(0)] });
  assert.deepEqual([waiting?.watchId, waiting?.canResume], ['w1', false]);
  assert.match(waiting!.detail, /^Resumes at /);
  assert.match(model({ watches: [watch(2)] })!.detail, /^Retry 2 of 3 at /);
  // A cancelled watch no longer speaks for the chat.
  assert.equal(model({ watches: [watch(0, 'cancelled')] })?.canResume, true);
  const stopped = model({ stop: { ...stop, retriesExhausted: true } });
  assert.deepEqual([stopped?.title, stopped?.canResume], ['Auto-resume stopped', false]);
});

test('quota is asked once per finished turn, never for a worker; auto-resume is off by default', () => {
  const session = {
    id: 's1',
    state: 'idle' as const,
    lastTurnStartedAt: at(-1),
    accountContextId: 'a',
  };
  assert.notEqual(nativeQuotaReadKey(session), '');
  assert.notEqual(
    nativeQuotaReadKey(session),
    nativeQuotaReadKey({ ...session, accountContextId: 'b' }),
  );
  assert.equal(nativeQuotaReadKey({ ...session, state: 'running' }), '');
  assert.equal(nativeQuotaReadKey({ ...session, workerManaged: true }), '');
  assert.equal(DEFAULT_OPERATOR_UI_PREFERENCES['chat.quota.autoResume'], false);
});
