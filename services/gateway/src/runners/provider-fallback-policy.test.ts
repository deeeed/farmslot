import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PRIVACY_TIERS,
  type PrivacyTier,
  type ProviderFallbackTarget,
  type ProviderRunnerAccountStatus,
  type ProviderRunnerUsageMirror,
} from '@farmslot/protocol';

import { nodeModelCatalogs } from './model-catalog.js';
import {
  dispatchProvider,
  resolvePrivacyTier,
  selectProviderFallbacks,
} from './provider-account-select.js';
import {
  collectProviderFallbackCandidates,
  usableSeat,
  usableSeats,
} from './provider-fallback-candidates.js';
import type { ExhaustionLedgerFile } from './usage-exhaustion-ledger.js';

function target(runner: string, model: string | null): ProviderFallbackTarget {
  const { provider, tier } = dispatchProvider(runner, model);
  assert.ok(provider && tier);
  return { id: `fallback:${runner}`, runner, model, provider, tier };
}

const CODEX = target('codex', 'gpt-6.2-astra');
const CLAUDE = target('claude', 'opus');
const ANTIGRAVITY = target('antigravity', 'gemini');
const CURSOR = target('cursor', 'composer-2.5');
const LITELLM = target('pi', 'litellm/kimi');
const SPARKS = target('pi', 'localsparks/deepseek');
const OMLX = target('pi', 'omlx/qwen');
const PRIVATE = new Set(['localsparks', 'omlx']);
const ALL = [CODEX, CLAUDE, ANTIGRAVITY, CURSOR, LITELLM, SPARKS, OMLX];

function offered(
  requested: { runner: string; model: string | null },
  tiers: { run?: PrivacyTier; project?: PrivacyTier } = {},
): string[] {
  const privacy = resolvePrivacyTier({
    run: tiers.run,
    project: tiers.project,
    requested,
  });
  return selectProviderFallbacks({
    privacy,
    requested,
    candidates: ALL,
    privateProviders: PRIVATE,
  }).allowed.map(({ provider }) => provider);
}

// A provider with no known tier leaves only the declared tier in force.
const UNLISTED = { runner: 'pi', model: 'unlisted/model' };

test('every declared source tier reaches exactly its allowed target tiers', () => {
  const reached = Object.fromEntries(
    PRIVACY_TIERS.map((project) => [project, offered(UNLISTED, { project })]),
  );
  assert.deepEqual(reached, {
    personal: ['codex', 'claude', 'antigravity', 'cursor', 'localsparks', 'omlx'],
    employer: ['litellm', 'localsparks', 'omlx'],
    local: ['localsparks', 'omlx'],
  });
});

test('an exhausted personal seat may move to other personal seats or local, never LiteLLM', () => {
  assert.deepEqual(offered(CODEX, { project: 'personal' }), [
    'claude',
    'antigravity',
    'cursor',
    'localsparks',
    'omlx',
  ]);
});

test('employer LiteLLM may move to local and never to a personal seat', () => {
  assert.deepEqual(offered(LITELLM, { project: 'employer' }), ['localsparks', 'omlx']);
});

test('with no declared tier the requested provider still binds the fallback', () => {
  assert.deepEqual(offered(LITELLM), ['localsparks', 'omlx']);
  assert.deepEqual(offered(SPARKS), ['omlx']);
  assert.ok(!offered(CLAUDE).includes('litellm'));
});

test('tiers only narrow: no run or project tier widens another constraint', () => {
  assert.deepEqual(offered(CODEX, { project: 'employer' }), ['localsparks', 'omlx']);
  assert.deepEqual(offered(CODEX, { project: 'employer', run: 'personal' }), [
    'localsparks',
    'omlx',
  ]);
  assert.deepEqual(offered(LITELLM, { project: 'personal' }), ['localsparks', 'omlx']);
  assert.deepEqual(offered(CODEX, { project: 'personal', run: 'local' }), ['localsparks', 'omlx']);
});

test('no known tier offers nothing', () => {
  assert.deepEqual(offered(UNLISTED), []);
});

test('a target is judged by its runner and model, not by the tier it claims', () => {
  const privacy = resolvePrivacyTier({
    run: undefined,
    project: 'employer',
    requested: LITELLM,
  });
  const mislabelled: ProviderFallbackTarget = { ...CODEX, tier: 'local' };
  const { allowed, refused } = selectProviderFallbacks({
    privacy,
    requested: LITELLM,
    candidates: [mislabelled, SPARKS],
    privateProviders: PRIVATE,
  });
  assert.deepEqual(allowed, [SPARKS]);
  assert.deepEqual(refused, [{ provider: 'codex', tier: 'local', reason: 'privacy_tier' }]);
});

const NOW = Date.parse('2026-12-19T10:00:00Z');
const LATER = '2026-12-19T13:30:00.000Z';

function seat(
  profile: string,
  active: boolean,
  remainingPercent: number,
): ProviderRunnerUsageMirror {
  return {
    accountEmail: null,
    remainingPercent,
    usedPercent: 100 - remainingPercent,
    resetsAt: LATER,
    loginMethod: null,
    source: 'native-rpc',
    seat: { profile, active },
  };
}

function row(fields: Partial<ProviderRunnerAccountStatus>): ProviderRunnerAccountStatus {
  return { runner: 'codex', status: 'bound', activeLabel: 'work', ...fields };
}

test('the offered seat is usable now, and only a rebinding runner leaves its active seat', () => {
  const seats = [seat('work', true, 0), seat('home', false, 40), seat('spare', false, 70)];
  assert.equal(usableSeat(row({ seats }), true, NOW)?.label, 'spare');
  assert.equal(usableSeat(row({ seats }), false, NOW), null);
  assert.equal(usableSeat(row({ seats, cooling: [{ label: 'spare' }] }), true, NOW)?.label, 'home');
  assert.equal(usableSeat(row({ status: 'error' }), true, NOW), null);
});

test('a seat reports the window that limits it, and unknown quota stays unknown', () => {
  const limited = {
    ...seat('work', true, 80),
    windows: [
      {
        kind: 'primary' as const,
        usedPercent: 20,
        remainingPercent: 80,
        resetsAt: LATER,
        windowMinutes: 300,
      },
      {
        kind: 'secondary' as const,
        usedPercent: 95,
        remainingPercent: 5,
        resetsAt: '2026-12-22T00:00:00.000Z',
        windowMinutes: 10080,
      },
    ],
  };
  assert.deepEqual(usableSeat(row({ seats: [limited] }), true, NOW)?.quota, {
    remainingPercent: 5,
    resetsAt: '2026-12-22T00:00:00.000Z',
    checkedAt: null,
  });
  assert.deepEqual(usableSeat(row({ usage: null }), true, NOW), { label: 'work', quota: null });
});

test('every self-hosted model the node lists is offered, and one model per hosted gateway', () => {
  const listed = ['localsparks/a', 'localsparks/b', 'litellm/x', 'litellm/y', 'unlisted/z'];
  nodeModelCatalogs.record('pi', 'fallback-node', listed);
  const candidates = collectProviderFallbackCandidates({
    machine: 'fallback-node',
    transport: 'tmux',
    snapshot: undefined,
  });
  assert.deepEqual(
    candidates.map(({ model, tier }) => [model, tier]),
    [
      ['litellm/x', 'employer'],
      ['localsparks/a', 'local'],
      ['localsparks/b', 'local'],
    ],
  );
});

test('a local name that points at a hosted address is refused', () => {
  const privacy = resolvePrivacyTier({ run: undefined, project: 'local', requested: OMLX });
  const { allowed, refused } = selectProviderFallbacks({
    privacy,
    requested: OMLX,
    candidates: [SPARKS],
    privateProviders: new Set(['omlx']),
  });
  assert.deepEqual(allowed, []);
  assert.deepEqual(refused, [
    { provider: 'localsparks', tier: 'local', reason: 'unverified_address' },
  ]);
});

test('a native run is offered only what the native registry lists', () => {
  const ids = ['localsparks/worker-only', 'omlx/native'];
  nodeModelCatalogs.record('pi', 'fallback-native', ids, {}, ['omlx/native']);
  const input = { machine: 'fallback-native', snapshot: undefined };
  const models = (transport: 'tmux' | 'native') =>
    collectProviderFallbackCandidates({ ...input, transport }).map(({ model }) => model);
  assert.deepEqual(models('tmux'), ids);
  assert.deepEqual(models('native'), ['omlx/native']);
});

test('same-runner healthy backup profiles rank before cross-provider fallbacks and honor scope + canonical fencing', () => {
  const backupLow: ProviderFallbackTarget = {
    id: 'fallback:claude:backup-2',
    runner: 'claude',
    model: 'opus',
    provider: 'claude',
    tier: 'personal',
    accountLabel: 'backup-2',
    accountIdentity: 'claude:backup2@example.com',
    profileScope: 'personal',
    failoverPriority: 2,
    quota: { remainingPercent: 95, resetsAt: LATER, checkedAt: null },
  };
  const backupHigh: ProviderFallbackTarget = {
    id: 'fallback:claude:backup-1',
    runner: 'claude',
    model: 'opus',
    provider: 'claude',
    tier: 'personal',
    accountLabel: 'backup-1',
    accountIdentity: 'claude:backup1@example.com',
    profileScope: 'personal',
    failoverPriority: 1,
    quota: { remainingPercent: 60, resetsAt: LATER, checkedAt: null },
  };
  const sameIdentityAlias: ProviderFallbackTarget = {
    id: 'fallback:claude:alias',
    runner: 'claude',
    model: 'opus',
    provider: 'claude',
    tier: 'personal',
    accountLabel: 'alias',
    accountIdentity: 'claude:failed@example.com',
    profileScope: 'personal',
    failoverPriority: 0,
  };
  const requested = {
    runner: 'claude',
    model: 'opus',
    accountLabel: 'ambient',
    accountIdentities: ['claude:failed@example.com'],
  };
  const privacy = resolvePrivacyTier({ run: undefined, project: 'personal', requested });
  const { allowed } = selectProviderFallbacks({
    privacy,
    requested,
    candidates: [CODEX, backupLow, sameIdentityAlias, backupHigh, SPARKS],
    privateProviders: PRIVATE,
  });
  assert.deepEqual(
    allowed.map((item) => item.id),
    ['fallback:claude:backup-1', 'fallback:claude:backup-2', 'fallback:codex', 'fallback:pi'],
  );

  // Employer-gated project refuses personal seats while permitting work/org-scoped backup seats.
  const workBackup: ProviderFallbackTarget = {
    id: 'fallback:claude:work-seat',
    runner: 'claude',
    model: 'opus',
    provider: 'claude',
    tier: 'employer',
    accountLabel: 'work-seat',
    accountIdentity: 'claude:org-work',
    profileScope: 'work',
    failoverPriority: 1,
  };
  const employerReq = {
    runner: 'claude',
    model: 'opus',
    accountLabel: 'work-primary',
    profileScope: 'work' as const,
  };
  const employerPrivacy = resolvePrivacyTier({
    run: undefined,
    project: 'employer',
    requested: employerReq,
  });
  const employerRes = selectProviderFallbacks({
    privacy: employerPrivacy,
    requested: employerReq,
    candidates: [backupHigh, workBackup, SPARKS],
    privateProviders: PRIVATE,
  });
  assert.deepEqual(
    employerRes.allowed.map((item) => item.id),
    ['fallback:claude:work-seat', 'fallback:pi'],
  );
  assert.ok(
    employerRes.refused.some((r) => r.provider === 'claude' && r.reason === 'privacy_tier'),
  );
});

test('collectProviderFallbackCandidates excludes seats fenced by canonical identity or expired auth', () => {
  const snapshot = {
    machine: 'macwork',
    checkedAt: '2026-12-19T10:00:00.000Z',
    runners: [
      {
        runner: 'claude',
        status: 'ambient' as const,
        activeLabel: 'ambient',
        seats: [
          {
            ...seat('ambient', true, 0),
            accountEmail: 'a@example.com',
            accountIdentity: 'claude:org-a',
          },
          {
            ...seat('fenced-copy', false, 90),
            accountEmail: 'a@example.com',
            accountIdentity: 'claude:org-a',
          },
          {
            ...seat('expired-mini', false, 80),
            accountEmail: 'mini@example.com',
            accountIdentity: 'claude:mini@example.com',
            authHealth: 'expired' as const,
          },
          {
            ...seat('healthy-work', false, 75),
            accountEmail: 'work@example.com',
            accountIdentity: 'claude:org-work',
            seat: {
              profile: 'healthy-work',
              active: false,
              scope: 'work' as const,
              failoverPriority: 1,
            },
          },
        ],
      },
    ],
  };
  const ledger = {
    version: 1 as const,
    entries: {
      'claude:org-a': {
        label: 'claude:org-a',
        provider: 'claude',
        accountIdentity: 'claude:org-a',
        tier: 'session' as const,
        exhaustedAt: '2026-12-19T09:00:00.000Z',
        expiresAt: LATER,
      },
    },
  };
  const targets = collectProviderFallbackCandidates({
    machine: 'macwork',
    transport: 'native',
    snapshot,
    nowMs: NOW,
    ledger,
  }).filter((t) => t.runner === 'claude');
  assert.deepEqual(
    targets.map((t) => ({ id: t.id, label: t.accountLabel, scope: t.profileScope, tier: t.tier })),
    [
      {
        id: 'fallback:claude:healthy-work',
        label: 'healthy-work',
        scope: 'work',
        tier: 'employer',
      },
    ],
  );
});

test('a spent Antigravity pool leaves the other pool eligible', () => {
  const GEMINI = 'Gemini Models';
  const OTHERS = 'Claude and GPT models';
  const nowMs = Date.parse('2026-12-19T00:00:00Z');
  const row = (spentPools: string[]): ProviderRunnerAccountStatus => ({
    runner: 'antigravity',
    status: 'ambient',
    activeLabel: 'ambient',
    cooling: spentPools.map((group) => ({
      label: 'ambient',
      group,
      tier: 'session',
      expiresAt: '2026-12-19T02:00:00Z',
    })),
    usage: {
      accountEmail: 'ann@example.test',
      remainingPercent: null,
      usedPercent: null,
      resetsAt: null,
      loginMethod: null,
      source: 'native-rpc',
      windows: [GEMINI, OTHERS].map((group) => ({
        kind: 'primary',
        group,
        usedPercent: spentPools.includes(group) ? 100 : 10,
        remainingPercent: spentPools.includes(group) ? 0 : 90,
        resetsAt: '2026-12-19T02:00:00Z',
        windowMinutes: 300,
      })),
    },
  });
  const usable = (spentPools: string[], model: string | null) =>
    usableSeats(row(spentPools), false, nowMs, { model }).length === 1;
  const gemini = 'gemini-3-pro';
  const claude = 'claude-sonnet-5';
  assert.deepEqual(
    [usable([GEMINI], gemini), usable([GEMINI], claude), usable([GEMINI], null)],
    [false, true, true],
  );
  assert.deepEqual([usable([OTHERS], gemini), usable([OTHERS], claude)], [true, false]);
  assert.equal(usable([GEMINI, OTHERS], null), false);

  // Without a quota sample the model's pool is still known, and so is what was fenced.
  const ledger: ExhaustionLedgerFile = {
    version: 1,
    entries: {
      gemini: {
        label: 'antigravity:ann@example.test',
        provider: 'antigravity',
        accountIdentity: 'antigravity:ann@example.test',
        group: GEMINI,
        pools: [GEMINI, OTHERS],
        tier: 'session',
        exhaustedAt: '2026-12-18T23:00:00Z',
        expiresAt: '2026-12-19T02:00:00Z',
        hadSuccessSinceExhaustion: false,
      },
    },
  };
  const unread = (cooled: string[], model: string | null, fences?: ExhaustionLedgerFile) => {
    const sample = row(cooled);
    const blind = { ...sample, usage: { ...sample.usage!, windows: [] } };
    return usableSeats(blind, false, nowMs, { model, ledger: fences }).length === 1;
  };
  assert.deepEqual([unread([GEMINI], gemini), unread([GEMINI], claude)], [false, true]);
  assert.deepEqual([unread([], gemini, ledger), unread([], claude, ledger)], [false, true]);
  assert.deepEqual([unread([GEMINI], null), unread([GEMINI, OTHERS], null)], [true, false]);
});
