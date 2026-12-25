import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { Methods } from '@farmslot/protocol';

import {
  loadActiveProviderProfiles,
  resolveProviderAccountForSlot,
} from '../runners/provider-accounts.js';

import { ingestLiveQuotaUpdate, mergeIdentityCooling } from './provider-accounts.js';

describe('provider accounts protocol surface', () => {
  it('registers providerAccounts.snapshot method name', () => {
    assert.equal(Methods.PROVIDER_ACCOUNTS_SNAPSHOT, 'providerAccounts.snapshot');
  });

  it('active profile drives machine-default resolve without slot binding', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'pa-ui-'));
    const auth = path.join(home, 'auth.json');
    mkdirSync(home, { recursive: true });
    writeFileSync(auth, '{}');
    writeFileSync(
      path.join(home, 'provider-accounts.json'),
      JSON.stringify({
        version: 1,
        accounts: { 'seat-ui': { provider: 'codex', authPath: auth } },
      }),
    );
    writeFileSync(
      path.join(home, 'active-provider-accounts.json'),
      JSON.stringify({ version: 1, profiles: { codex: 'seat-ui' } }),
    );
    const profiles = loadActiveProviderProfiles(home);
    assert.equal(profiles.codex, 'seat-ui');
    const resolved = resolveProviderAccountForSlot({
      slotId: '__machine__macwork',
      home,
      forcedLabel: profiles.codex,
    });
    assert.equal(resolved.label, 'seat-ui');
    assert.equal(resolved.ambient, false);
  });

  it('live quota exhaustion on one machine immediately fences sibling machines sharing the canonical identity', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'pa-live-fence-'));
    const nowMs = Date.parse('2026-12-25T10:00:00.000Z');
    const resetsAt = '2026-12-26T15:00:00.000Z';
    const result = ingestLiveQuotaUpdate({
      machine: 'macwork',
      runner: 'claude',
      accountIdentities: ['claude:org-shared', 'claude:abreton@siteed.net'],
      quota: {
        windows: [
          {
            kind: 'primary',
            usedPercent: 100,
            remainingPercent: 0,
            resetsAt,
            windowMinutes: 10_080,
          },
        ],
        source: 'native-event',
        observedAt: new Date(nowMs).toISOString(),
      },
      home,
      now: () => nowMs,
    });
    assert.equal(result.fenced, true);
    assert.equal(result.resetsAt, resetsAt);

    const siblingCooling = mergeIdentityCooling(
      {
        runner: 'claude',
        activeLabel: 'ambient',
        usage: {
          accountEmail: 'abreton@siteed.net',
          accountIdentity: 'claude:org-shared',
          remainingPercent: 50,
          usedPercent: 50,
          resetsAt: null,
          loginMethod: 'max · claude.ai',
          source: 'claude-auth',
        },
      },
      [],
      { home, now: () => nowMs + 60_000 },
    );
    assert.equal(siblingCooling.length, 1);
    assert.equal(siblingCooling[0]?.label, 'ambient');
    assert.equal(siblingCooling[0]?.expiresAt, resetsAt);
  });

  it('does not write an unscoped fence when a live quota event has no confirmed canonical identity', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'pa-live-unresolved-'));
    const nowMs = Date.parse('2026-12-25T10:00:00.000Z');
    const resetsAt = '2026-12-26T15:00:00.000Z';
    const result = ingestLiveQuotaUpdate({
      machine: 'unseen-host',
      runner: 'claude',
      profileId: 'personal-2',
      quota: {
        windows: [
          {
            kind: 'primary',
            usedPercent: 100,
            remainingPercent: 0,
            resetsAt,
            windowMinutes: 10_080,
          },
        ],
        source: 'native-event',
        observedAt: new Date(nowMs).toISOString(),
      },
      home,
      now: () => nowMs,
    });
    assert.equal(result.fenced, false);
    assert.deepEqual(result.identities, []);
  });
});
