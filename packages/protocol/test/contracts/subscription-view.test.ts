import assert from 'node:assert/strict';
import test from 'node:test';

import {
  canonicalAccountIdentity,
  type ProviderAccountsSnapshot,
  type ProviderRunnerCoolingEntry,
} from '../../src/contracts/provider-accounts.js';
import { fleetDeduplicatedAccounts } from '../../src/contracts/provider-fleet-accounts.js';
import type { ProviderUsageWindow } from '../../src/contracts/provider-usage-windows.js';
import {
  accountDisplayName,
  maskEmail,
  maskEmailText,
  providerCapacity,
  providerCapacityLabel,
  quotaPace,
  resetCreditsLabel,
} from '../../src/contracts/subscription-view.js';
import {
  SUBSCRIPTIONS_VIEW,
  subscriptionsHash,
} from '../../src/surfaces/subscriptions-view-state.js';

const NOW = Date.parse('2026-12-19T12:00:00Z');
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

function window(used: number, resetsIn: number, group?: string): ProviderUsageWindow {
  return {
    kind: 'primary',
    usedPercent: used,
    remainingPercent: 100 - used,
    resetsAt: at(resetsIn),
    windowMinutes: 300,
    ...(group ? { group } : {}),
  };
}

function host(
  machine: string,
  email: string | null,
  windows: ProviderUsageWindow[],
  observedAt: string,
  extra: { runner?: string; cooling?: ProviderRunnerCoolingEntry[]; signedOut?: boolean } = {},
): ProviderAccountsSnapshot['machines'][number] {
  return {
    machine,
    checkedAt: observedAt,
    runners: [
      {
        runner: extra.runner ?? 'claude',
        status: 'ambient',
        activeLabel: 'ambient',
        cooling: extra.cooling ?? [],
        usage: {
          accountEmail: email,
          remainingPercent: null,
          usedPercent: null,
          resetsAt: null,
          loginMethod: null,
          source: 'native-rpc',
          windows,
          observedAt,
          ...(extra.signedOut ? { authHealth: 'signed_out' as const } : {}),
        },
      },
    ],
  };
}

const EMAIL = 'ann@example.test';

test('the freshest sample of a window wins, so a stale host never hides a refill', () => {
  const stale = host('old', EMAIL, [window(98, 20)], at(-120));
  const fresh = host('new', EMAIL, [window(3, 290)], at(-1));
  for (const machines of [
    [stale, fresh],
    [fresh, stale],
  ]) {
    const [account, ...others] = fleetDeduplicatedAccounts({ machines }, NOW);
    assert.equal(others.length, 0);
    assert.deepEqual(account?.machines, ['new', 'old']);
    assert.deepEqual(
      account?.windows.map(({ used, observedAt }) => [used, observedAt]),
      [[3, at(-1)]],
    );
  }
});

test('an expired window gives way to an older sample that still runs', () => {
  const machines = [
    host('a', EMAIL, [window(60, -5)], at(-6)),
    host('b', EMAIL, [window(40, 100)], at(-30)),
  ];
  assert.equal(fleetDeduplicatedAccounts({ machines }, NOW)[0]?.windows[0]?.used, 40);
});

test('unidentified logins stay apart even with identical quota', () => {
  const quota = [window(42, 60, 'Gemini Models')];
  const agy = { runner: 'antigravity' };
  const machines = [
    host('a', null, quota, at(-1), agy),
    host('b', null, quota, at(-1), agy),
    host('c', EMAIL, quota, at(-1), agy),
    host('d', EMAIL, quota, at(-1), agy),
  ];
  const accounts = fleetDeduplicatedAccounts({ machines }, NOW);
  assert.deepEqual(accounts.map((account) => account.machines.join('+')).sort(), ['a', 'b', 'c+d']);
  assert.equal(accountDisplayName(null), 'Account not identified');
});

test('a spent pool of several does not cool the account', () => {
  const windows = [window(100, 60, 'Gemini Models'), window(5, 60, 'Claude and GPT models')];
  const cooling = [
    { label: 'ambient', group: 'Gemini Models', tier: 'session' as const, expiresAt: at(60) },
  ];
  const [account] = fleetDeduplicatedAccounts(
    { machines: [host('a', EMAIL, windows, at(-1), { runner: 'antigravity', cooling })] },
    NOW,
  );
  assert.equal(account?.cooling, false);
  assert.deepEqual(account?.coolingPools, [{ group: 'Gemini Models', coolingFor: '1h' }]);
  assert.equal(providerCapacity([account!]).available, 1);
});

test('capacity counts accounts and names the next refill', () => {
  const machines = [
    host('a', 'a@example.test', [window(10, 200)], at(-1)),
    host('b', 'b@example.test', [window(20, 200)], at(-1)),
    host('c', 'c@example.test', [window(100, 40)], at(-1)),
  ];
  const accounts = fleetDeduplicatedAccounts({ machines }, NOW);
  assert.equal(accounts[0]?.email, 'c@example.test');
  assert.equal(
    providerCapacityLabel('claude', providerCapacity(accounts), NOW),
    'Two of three Claude accounts available, next refill in 40m',
  );
  const out = fleetDeduplicatedAccounts(
    { machines: [host('a', EMAIL, [window(10, 200)], at(-1), { signedOut: true })] },
    NOW,
  );
  assert.equal(
    providerCapacityLabel('codex', providerCapacity(out), NOW),
    'None of one Codex account available',
  );
});

test('pace compares use with the time passed and flags gaps over five points', () => {
  // 150 of 300 minutes left: even spending is at 50%.
  const pace = (used: number | null) =>
    quotaPace({ used, resetsAt: at(150), windowMinutes: 300 }, NOW);
  assert.deepEqual(pace(56), { expected: 50, gap: 6, state: 'ahead' });
  assert.equal(pace(55)?.state, 'even');
  assert.equal(pace(45)?.state, 'even');
  assert.equal(pace(44)?.state, 'behind');
  assert.equal(pace(null), null);
  assert.equal(quotaPace({ used: 5, resetsAt: at(-1), windowMinutes: 300 }, NOW), null);
  assert.equal(quotaPace({ used: 5, resetsAt: at(10), windowMinutes: null }, NOW), null);
});

test('emails are masked everywhere they can appear', () => {
  assert.equal(maskEmail(EMAIL), 'a•••@e•••.test');
  assert.equal(maskEmail('no-at-sign'), '•••');
  assert.equal(accountDisplayName(EMAIL), 'a•••@e•••.test');
  assert.equal(accountDisplayName(EMAIL, true), EMAIL);
  assert.equal(maskEmailText(`login of <${EMAIL}> failed`), 'login of <a•••@e•••.test> failed');
});

test('a link names an account by reference only', () => {
  const ref = 'acct_0123456789abcdef01234567';
  const params = new URLSearchParams();
  SUBSCRIPTIONS_VIEW.account.write(params, EMAIL);
  assert.equal(params.toString(), '');
  SUBSCRIPTIONS_VIEW.account.write(params, ref);
  assert.equal(params.toString(), `account=${ref}`);
  assert.equal(SUBSCRIPTIONS_VIEW.account.read(new URLSearchParams({ account: EMAIL })), '');
  assert.equal(subscriptionsHash('mini'), '#config/subscriptions?machine=mini');
  assert.equal(subscriptionsHash(), '#config/subscriptions');
});

test('usage recorded under an email two organizations share is claimed by neither', () => {
  const inOrganization = (machine: string, organization: string) => {
    const seen = host(machine, EMAIL, [window(10, 60)], at(-1));
    Object.assign(seen.runners[0]!.usage!, {
      accountIdentity: `claude:${organization}`,
      accountRef: `acct_${organization}`,
      accountRefAliases: ['acct_email'],
    });
    return seen;
  };
  const refs = (machines: ProviderAccountsSnapshot['machines']) =>
    fleetDeduplicatedAccounts({ machines }, NOW).map(({ accountRefs }) => accountRefs);
  assert.deepEqual(refs([inOrganization('a', 'org-1'), inOrganization('b', 'org-1')]), [
    ['acct_org-1', 'acct_email'],
  ]);
  assert.deepEqual(refs([inOrganization('a', 'org-1'), inOrganization('b', 'org-2')]), [
    ['acct_org-1'],
    ['acct_org-2'],
  ]);
});

test('banked resets read as a count with the next expiry', () => {
  const label = (availableCount: number, minutes?: number) =>
    resetCreditsLabel({ availableCount, ...(minutes ? { nextExpiresAt: at(minutes) } : {}) }, NOW);
  assert.equal(label(0), null);
  assert.equal(resetCreditsLabel(null, NOW), null);
  assert.equal(label(2), '2 banked resets');
  assert.equal(label(1, 90), '1 banked reset, expires in 1h 30m');
  assert.equal(label(2, 90), '2 banked resets, next expires in 1h 30m');
});

test('members of one workspace stay apart; an email-only host joins its one workspace', () => {
  const identity = (accountId: string | undefined, email: string) =>
    canonicalAccountIdentity('codex', { accountId, email });
  assert.equal(identity('Team', 'A@x.test'), 'codex:team/a@x.test');
  assert.notEqual(identity('team', 'a@x.test'), identity('team', 'b@x.test'));
  assert.equal(canonicalAccountIdentity('codex', { accountId: 'team' }), null);
  const seat = (machine: string, accountIdentity: string | null) => {
    const row = host(machine, 'a@x.test', [window(10, 60)], at(-1), { runner: 'codex' });
    Object.assign(row.runners[0]!.usage!, { accountIdentity });
    return row;
  };
  const merged = fleetDeduplicatedAccounts(
    { machines: [seat('new', identity('team', 'a@x.test')), seat('old', null)] },
    NOW,
  );
  assert.deepEqual(
    merged.map(({ machines }) => machines),
    [['new', 'old']],
  );
});
