// A scripted `codex` whose app-server serves one account from a JSON file, for reset tests and
// proofs. It answers like the provider: one idempotency key spends at most one credit. No network,
// no real login.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const hours = (count) => Math.floor(Date.now() / 1000) + count * 3600;

/** An account with both windows spent and `credits` banked resets. */
export function scriptedAccount(email, accountId, credits = ['credit-1', 'credit-2']) {
  return {
    email,
    accountId,
    used: { primary: 100, secondary: 81 },
    resetsAt: { primary: hours(3), secondary: hours(90) },
    credits: credits.map((id, index) => ({
      id,
      resetType: 'codexRateLimits',
      status: 'available',
      grantedAt: hours(-24),
      expiresAt: hours(24 * (3 + index)) + 1800,
      title: 'Full limit reset',
      description: null,
    })),
    /** Idempotency key to the credit it spent. */
    keys: {},
    /** 'answer' | 'silent' (spends, never answers) | 'exit' (spends, dies) | 'stale' | 'old' |
     *  'late' (the first read after a reset also carries a notification with the old limits) */
    mode: 'answer',
    /** Every request that reached the account, in order. */
    calls: [],
  };
}

export const readAccount = (file) => JSON.parse(readFileSync(file, 'utf8'));
export function writeAccount(file, account) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(account));
}
export const editAccount = (file, change) => {
  const account = readAccount(file);
  change(account);
  writeAccount(file, account);
};
export const consumeCalls = (file) =>
  readAccount(file).calls.filter(({ method }) => method.endsWith('/consume'));

/** Installs `codex` at `executable`; the login is whatever account file `pointer` names. */
export function installScriptedCodex(executable, pointer, accountFile) {
  mkdirSync(path.dirname(executable), { recursive: true });
  writeFileSync(pointer, accountFile);
  writeFileSync(
    executable,
    `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('codex-cli 0.172.0'); process.exit(0); }
const fs = require('node:fs');
const file = () => fs.readFileSync(${JSON.stringify(pointer)}, 'utf8').trim();
const load = () => JSON.parse(fs.readFileSync(file(), 'utf8'));
const save = (account) => { const temp = file() + '.' + process.pid; fs.writeFileSync(temp, JSON.stringify(account)); fs.renameSync(temp, file()); };
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
let late;
function limits(account, details) {
  const window = (name, minutes) => ({ usedPercent: account.used[name], windowDurationMins: minutes, resetsAt: account.resetsAt[name] });
  const credits = account.credits.filter((credit) => credit.status === 'available');
  return {
    rateLimits: { primary: window('primary', 300), secondary: window('secondary', 10080) },
    rateLimitResetCredits: { availableCount: credits.length, credits: details ? credits : null },
    accountId: account.accountId,
  };
}
function consume(account, { idempotencyKey, creditId }) {
  if (account.keys[idempotencyKey]) return 'alreadyRedeemed';
  const credit = account.credits.find((entry) => entry.status === 'available' && (!creditId || entry.id === creditId));
  if (!credit) return 'noCredit';
  if (!account.used.primary && !account.used.secondary) return 'nothingToReset';
  credit.status = 'redeemed';
  account.keys[idempotencyKey] = credit.id;
  if (account.mode !== 'stale') account.used = { primary: 0, secondary: 0 };
  return 'reset';
}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params = {} } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') return send({ id, result: {} });
  const account = load();
  if (method === 'account/read')
    return send({ id, result: { account: { type: 'chatgpt', email: account.email, planType: 'pro' }, requiresOpenaiAuth: true } });
  if (method === 'account/rateLimits/read') {
    if (late) send({ method: 'account/rateLimits/updated', params: { rateLimits: late } });
    late = undefined;
    // Not journalled in the account: two hosts read at once, and only consumption is exclusive.
    fs.appendFileSync(file() + '.reads', JSON.stringify(params) + '\\n');
    return send({ id, result: limits(account, !params.excludeResetCreditDetails) });
  }
  if (method === 'account/rateLimitResetCredit/consume' && account.mode !== 'old') {
    if (account.mode === 'late') late = limits(account).rateLimits;
    const outcome = consume(account, params);
    account.calls.push({ method, ...params, outcome });
    save(account);
    if (account.mode === 'exit') process.exit(1);
    if (account.mode === 'silent') return;
    return send({ id, result: { outcome } });
  }
  send({ id, error: { code: -32600, message: 'unknown variant ' + method } });
});
`,
  );
  chmodSync(executable, 0o755);
}
