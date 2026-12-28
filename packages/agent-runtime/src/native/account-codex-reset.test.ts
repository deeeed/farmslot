import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  consumeCalls,
  editAccount,
  installScriptedCodex,
  readAccount,
  scriptedAccount,
  writeAccount,
} from '../../../../scripts/lib/scripted-codex-account.mjs';

import { observeCodexAccount, useCodexReset } from './account-codex.js';

const EMAIL = 'ann@example.test';
const IDENTITY = `codex:acct-a/${EMAIL}`;

function seat(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'codex-reset-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'account.json');
  const executable = join(root, 'codex');
  writeAccount(file, scriptedAccount(EMAIL, 'acct-a'));
  installScriptedCodex(executable, join(root, 'login'), file);
  const context = { cwd: root, executable, env: { PATH: process.env.PATH } };
  const spend = (idempotencyKey: string, extra = {}) =>
    useCodexReset({ ...context, expectedIdentity: IDENTITY, idempotencyKey, ...extra });
  return { context, file, spend };
}

test('routine reads count banked resets; details arrive only when asked for', async (t) => {
  const { context, file } = seat(t);
  const [routine, detailed] = await Promise.all([
    observeCodexAccount({ ...context, quota: true }),
    observeCodexAccount({ ...context, quota: true, resetDetails: true }),
  ]);
  assert.deepEqual(routine.quota?.resetCredits, { availableCount: 2 });
  assert.deepEqual(routine.identity, { email: EMAIL, accountId: 'acct-a' });
  const credits = detailed.quota?.resetCredits;
  assert.deepEqual(
    credits?.options?.map(({ id }) => id),
    ['credit-1', 'credit-2'],
  );
  assert.equal(credits?.nextExpiresAt, credits?.options?.[0]?.expiresAt);
  const asked = readFileSync(`${file}.reads`, 'utf8').trim().split('\n');
  assert.deepEqual(asked.map((line) => JSON.parse(line).excludeResetCreditDetails).sort(), [
    false,
    true,
  ]);
});

test('a reset answers with a new sample, and its retry spends nothing more', async (t) => {
  const { file, spend } = seat(t);
  const first = await spend('key-1', { creditId: 'credit-2' });
  assert.equal(first.status === 'answered' && first.outcome, 'reset');
  assert.deepEqual(
    first.status === 'answered' && first.quota?.windows.map((window) => window.remainingPercent),
    [100, 100],
  );
  const again = await spend('key-1', { creditId: 'credit-2' });
  assert.equal(again.status === 'answered' && again.outcome, 'alreadyRedeemed');
  const [nothing, none] = [await spend('key-2'), await spend('key-3', { creditId: 'credit-2' })];
  assert.equal(nothing.status === 'answered' && nothing.outcome, 'nothingToReset');
  assert.equal(none.status === 'answered' && none.outcome, 'noCredit');
  assert.equal(readAccount(file).credits.filter((c) => c.status === 'redeemed').length, 1);
});

test('an old quota notification does not outlive the read it arrived in', async (t) => {
  const { file, spend } = seat(t);
  editAccount(file, (account) => (account.mode = 'late'));
  const result = await spend('key-1');
  assert.deepEqual(
    result.status === 'answered' && result.quota?.windows.map((window) => window.remainingPercent),
    [100, 100],
  );
});

test('another login, or one that cannot be read, is refused before anything is sent', async (t) => {
  const { file, spend } = seat(t);
  // The same email in another workspace has its own quota and credits.
  editAccount(file, (account) => (account.accountId = 'acct-b'));
  assert.deepEqual(await spend('key-1'), { status: 'refused', reason: 'identity-changed' });
  editAccount(file, (account) => {
    account.accountId = 'acct-a';
    account.email = 'bob@example.test';
  });
  assert.deepEqual(await spend('key-1'), { status: 'refused', reason: 'identity-changed' });
  assert.deepEqual(await spend('key-1', { executable: '/nonexistent/codex' }), {
    status: 'refused',
    reason: 'unavailable',
  });
  assert.deepEqual(consumeCalls(file), []);
});

test('a lost answer is unknown and an old app-server is a refusal', async (t) => {
  const { file, spend } = seat(t);
  editAccount(file, (account) => (account.mode = 'old'));
  assert.deepEqual(await spend('key-1'), { status: 'refused', reason: 'unsupported' });
  editAccount(file, (account) => (account.mode = 'silent'));
  assert.deepEqual(await spend('key-1', { timeoutMs: 150 }), { status: 'unknown' });
  editAccount(file, (account) => (account.mode = 'exit'));
  assert.deepEqual(await spend('key-1'), { status: 'unknown' });
  assert.equal(consumeCalls(file).length, 2);
  assert.equal(readAccount(file).credits.filter((c) => c.status === 'redeemed').length, 1);
});
