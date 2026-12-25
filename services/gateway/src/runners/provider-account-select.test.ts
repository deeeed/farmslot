import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { applyRunnerAccountBindToLaunch } from '../methods/dispatch/account-bind.js';

import { nextFailoverLabel, selectEligibleProviderAccount } from './provider-account-select.js';
import {
  configuredProviderSeats,
  providerFailoverCandidates,
  resolveProviderAccountForSlot,
} from './provider-accounts.js';
import {
  clearSeatIdentityCache,
  getSeatIdentitiesByLabel,
  recordMachineSeatIdentities,
} from './seat-identity-cache.js';
import { markAccountExhausted } from './usage-exhaustion-ledger.js';
import { isProviderUsageLimitError } from './usage-limit-error.js';

function writeConfig(home: string, body: unknown): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(home, 'provider-accounts.json'), JSON.stringify(body));
}

describe('provider account select + failover', () => {
  it('selects slot binding when eligible', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'select-bound-'));
    const authA = path.join(home, 'a.json');
    const authB = path.join(home, 'b.json');
    writeConfig(home, {
      version: 1,
      accounts: {
        a: { provider: 'codex', authPath: authA },
        b: { provider: 'codex', authPath: authB },
      },
      slotBindings: { 'slot-1': 'a' },
      failoverPool: ['a', 'b'],
    });
    const resolved = await selectEligibleProviderAccount({
      slotId: 'slot-1',
      home,
      spawn: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    });
    assert.equal(resolved.label, 'a');
  });

  it('skips guard below-threshold without writing ledger then still can select next', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'select-guard-'));
    writeConfig(home, {
      version: 1,
      accounts: {
        a: { provider: 'codex', authPath: path.join(home, 'a.json') },
        b: { provider: 'codex', authPath: path.join(home, 'b.json') },
      },
      slotBindings: { 'slot-1': 'a' },
      failoverPool: ['a', 'b'],
      guard: {
        enabled: true,
        command: ['codexbar', 'guard', '--json'],
      },
    });
    let calls = 0;
    const resolved = await selectEligibleProviderAccount({
      slotId: 'slot-1',
      home,
      spawn: async () => {
        calls += 1;
        if (calls === 1) {
          return {
            exitCode: 1,
            stdout: JSON.stringify({ decision: 'insufficient' }),
            stderr: '',
          };
        }
        return { exitCode: 0, stdout: JSON.stringify({ decision: 'safe' }), stderr: '' };
      },
    });
    assert.equal(resolved.label, 'b');
    // Guard skip must not mark exhaustion
    const { isAccountExhausted } = await import('./usage-exhaustion-ledger.js');
    assert.equal(isAccountExhausted('a', { home }), false);
  });

  it('nextFailoverLabel returns next non-exhausted account', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'select-next-'));
    writeConfig(home, {
      version: 1,
      accounts: {
        a: { provider: 'codex', authPath: path.join(home, 'a.json') },
        b: { provider: 'codex', authPath: path.join(home, 'b.json') },
      },
      failoverPool: ['a', 'b'],
    });
    const next = nextFailoverLabel({
      slotId: 's',
      failedLabel: 'a',
      triedLabels: ['a'],
      home,
    });
    assert.equal(next?.label, 'b');
  });

  it('throws naming accounts when every candidate is exhausted', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'select-all-exhausted-'));
    writeConfig(home, {
      version: 1,
      accounts: {
        a: { provider: 'codex', authPath: path.join(home, 'a.json') },
        b: { provider: 'codex', authPath: path.join(home, 'b.json') },
      },
      slotBindings: { s: 'a' },
      failoverPool: ['a', 'b'],
    });
    markAccountExhausted({ label: 'a', home, now: () => 1000 });
    markAccountExhausted({ label: 'b', home, now: () => 1000 });
    await assert.rejects(
      () => selectEligibleProviderAccount({ slotId: 's', home, now: () => 1000 }),
      (err: unknown) => {
        assert.equal(isProviderUsageLimitError(err), true);
        if (isProviderUsageLimitError(err)) {
          assert.match(err.message, /a/);
          assert.match(err.message, /b/);
          assert.match(err.message, /Earliest cooling expiry|cooling expiry/i);
        }
        return true;
      },
    );
  });

  it('unifies nativeProfiles with privacyTier filtering and resolves Codex native auth.json', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'select-native-privacy-'));
    const personalDir = path.join(home, 'profiles', 'codex', 'personal-seat');
    const workDir = path.join(home, 'profiles', 'codex', 'work-seat');
    const claudeWorkDir = path.join(home, 'profiles', 'claude', 'claude-work');
    mkdirSync(personalDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    mkdirSync(claudeWorkDir, { recursive: true });
    writeConfig(home, {
      version: 1,
      accounts: {
        legacy: { provider: 'codex', authPath: path.join(home, 'legacy-auth.json') },
      },
      nativeProfiles: {
        'personal-seat': {
          id: 'personal-seat',
          runner: 'codex',
          directory: personalDir,
          accountContextId: '11111111-1111-4111-8111-111111111111',
          state: 'active',
          scope: 'personal',
          failoverPriority: 1,
        },
        'work-seat': {
          id: 'work-seat',
          runner: 'codex',
          directory: workDir,
          accountContextId: '22222222-2222-4222-8222-222222222222',
          state: 'active',
          scope: 'work',
          failoverPriority: 2,
        },
        'claude-work': {
          id: 'claude-work',
          runner: 'claude',
          directory: claudeWorkDir,
          accountContextId: '33333333-3333-4333-8333-333333333333',
          state: 'active',
          scope: 'work',
          failoverPriority: 1,
        },
      },
    });

    // Employer privacy tier excludes legacy/personal/ambient and leaves only work-seat.
    assert.deepEqual(
      providerFailoverCandidates({ provider: 'codex', home, privacyTier: 'employer' }),
      ['work-seat'],
    );
    const resolvedCodex = resolveProviderAccountForSlot({
      slotId: 'slot-1',
      provider: 'codex',
      forcedLabel: 'work-seat',
      home,
    });
    assert.equal(resolvedCodex.authPath, path.join(workDir, 'auth.json'));

    // Seats distinguish legacy accounts from native profiles so shadow-home checks don't break legacy probes.
    const seats = configuredProviderSeats('codex', home);
    assert.equal(seats.find((s) => s.label === 'legacy')?.kind, 'account');
    assert.equal(seats.find((s) => s.label === 'work-seat')?.kind, 'native-profile');

    // Claude non-ambient bind injects CLAUDE_CONFIG_DIR and strips ambient auth tokens.
    const resolvedClaude = await selectEligibleProviderAccount({
      slotId: 'slot-1',
      provider: 'claude',
      privacyTier: 'employer',
      home,
    });
    assert.equal(resolvedClaude.label, 'claude-work');
    const boundLaunch = applyRunnerAccountBindToLaunch('claude', 'claude --print', {
      account: resolvedClaude,
      bind: {
        accountLabel: resolvedClaude.label,
        authPath: resolvedClaude.authPath,
        launchAccountLabel: resolvedClaude.label,
      },
    });
    assert.match(
      boundLaunch,
      /unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN/,
    );
    assert.ok(boundLaunch.includes(`CLAUDE_CONFIG_DIR='${claudeWorkDir}'`));

    // Seat identity cache maps labels to canonical identities for cross-label exhaustion fencing.
    clearSeatIdentityCache();
    recordMachineSeatIdentities('macwork', [
      {
        runner: 'claude',
        status: 'bound',
        activeLabel: 'claude-work',
        usage: {
          accountEmail: 'shared@corp.example',
          accountIdentity: 'claude:org:org-1',
          remainingPercent: 0,
          usedPercent: 100,
          resetsAt: null,
          loginMethod: 'oauth',
          source: 'claude-auth',
        },
        seats: [
          {
            accountEmail: 'shared@corp.example',
            accountIdentity: 'claude:org:org-1',
            remainingPercent: 0,
            usedPercent: 100,
            resetsAt: null,
            loginMethod: 'oauth',
            source: 'claude-auth',
            seat: { profile: 'claude-work', active: true, scope: 'work' },
          },
        ],
      },
    ]);
    const cached = getSeatIdentitiesByLabel('macwork', 'claude');
    assert.ok(cached.get('claude-work')?.includes('claude:org:org-1'));
    assert.ok(cached.get('claude-work')?.includes('claude:shared@corp.example'));
    clearSeatIdentityCache();

    // A Codex slot binding and Codex-only failoverPool must not break Claude resolution or candidates.
    const codexBoundHome = mkdtempSync(path.join(tmpdir(), 'select-codex-bound-claude-'));
    const codexAuth = path.join(codexBoundHome, 'codex-a.json');
    writeFileSync(codexAuth, '{}');
    writeConfig(codexBoundHome, {
      version: 1,
      accounts: { 'codex-a': { provider: 'codex', authPath: codexAuth } },
      slotBindings: { 'slot-1': 'codex-a' },
      failoverPool: ['codex-a'],
    });
    assert.deepEqual(providerFailoverCandidates({ provider: 'claude', home: codexBoundHome }), [
      'ambient',
    ]);
    const claudeOnCodexSlot = await selectEligibleProviderAccount({
      slotId: 'slot-1',
      provider: 'claude',
      home: codexBoundHome,
    });
    assert.equal(claudeOnCodexSlot.label, 'ambient');
    assert.equal(claudeOnCodexSlot.ambient, true);

    // An explicit empty failoverPool still launches a healthy primary seat but refuses rotation on exhaustion.
    const emptyPoolHome = mkdtempSync(path.join(tmpdir(), 'select-empty-pool-'));
    const workAuthDir = path.join(emptyPoolHome, 'work-primary');
    mkdirSync(workAuthDir, { recursive: true });
    writeFileSync(path.join(workAuthDir, 'auth.json'), '{}');
    writeConfig(emptyPoolHome, {
      version: 1,
      accounts: {},
      slotBindings: { 'slot-1': 'work-primary' },
      failoverPool: [],
      nativeProfiles: {
        'work-primary': {
          id: 'work-primary',
          runner: 'codex',
          directory: workAuthDir,
          accountContextId: '44444444-4444-4444-8444-444444444444',
          state: 'active',
          scope: 'work',
        },
      },
    });
    const healthyPrimary = await selectEligibleProviderAccount({
      slotId: 'slot-1',
      provider: 'codex',
      privacyTier: 'employer',
      home: emptyPoolHome,
    });
    assert.equal(healthyPrimary.label, 'work-primary');
    markAccountExhausted({ label: 'work-primary', provider: 'codex', home: emptyPoolHome });
    await assert.rejects(
      selectEligibleProviderAccount({
        slotId: 'slot-1',
        provider: 'codex',
        privacyTier: 'employer',
        home: emptyPoolHome,
      }),
      isProviderUsageLimitError,
    );
  });
});
