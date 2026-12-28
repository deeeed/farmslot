import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { DEFAULT_EXTENDED_COOLING_MS, DEFAULT_SESSION_COOLING_MS } from './provider-accounts.js';
import {
  exhaustionLedgerPath,
  findActiveExhaustion,
  isAccountExhausted,
  loadExhaustionLedger,
  markAccountExhausted,
  providerResetExpiry,
  recordAccountSuccess,
} from './usage-exhaustion-ledger.js';

describe('usage exhaustion ledger', () => {
  it('writes session-tier entry and survives reload (restart)', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'exhaustion-session-'));
    let now = 1_000_000;
    const entry = markAccountExhausted({
      label: 'codex-a',
      home,
      now: () => now,
    });
    assert.equal(entry.tier, 'session');
    assert.equal(Date.parse(entry.expiresAt), now + DEFAULT_SESSION_COOLING_MS);

    const reloaded = loadExhaustionLedger(home);
    assert.equal(reloaded.entries['codex-a']?.tier, 'session');
    assert.equal(isAccountExhausted('codex-a', { home, now: () => now }), true);

    // After expiry, selectable again with no manual clearing.
    now = Date.parse(entry.expiresAt) + 1;
    assert.equal(isAccountExhausted('codex-a', { home, now: () => now }), false);
  });

  it('escalates to extended on re-exhaustion after expiry without success', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'exhaustion-escalated-'));
    let now = 2_000_000;
    const first = markAccountExhausted({ label: 'codex-a', home, now: () => now });
    assert.equal(first.tier, 'session');

    now = Date.parse(first.expiresAt) + 1;
    const second = markAccountExhausted({ label: 'codex-a', home, now: () => now });
    assert.equal(second.tier, 'extended');
    assert.equal(Date.parse(second.expiresAt), now + DEFAULT_EXTENDED_COOLING_MS);
  });

  it('successful run clears exhaustion (tier reset)', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'exhaustion-success-'));
    const now = 3_000_000;
    markAccountExhausted({ label: 'codex-a', home, now: () => now });
    recordAccountSuccess({ label: 'codex-a', home, now: () => now });
    assert.equal(isAccountExhausted('codex-a', { home, now: () => now }), false);
    assert.equal(loadExhaustionLedger(home).entries['codex-a'], undefined);

    // Next exhaustion is session again (not extended).
    const again = markAccountExhausted({ label: 'codex-a', home, now: () => now + 10 });
    assert.equal(again.tier, 'session');
  });

  it('persists ledger file under farmslot home', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'exhaustion-file-'));
    markAccountExhausted({ label: 'x', home, now: () => 10 });
    const raw = readFileSync(path.join(home, 'provider-usage-exhaustion.json'), 'utf8');
    assert.match(raw, /"version": 1/);
    assert.match(raw, /"x"/);
  });

  it('honors an exact provider resetsAt and keeps cooling until that reset', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'exhaustion-reset-'));
    const now = Date.parse('2026-12-19T00:00:00Z');
    const entry = markAccountExhausted({
      label: 'codex-a',
      home,
      now: () => now,
      resetsAt: '2026-12-21T22:28:31Z',
    });
    assert.equal(entry.expiresAt, '2026-12-21T22:28:31.000Z');
    assert.equal(entry.expirySource, 'provider');
    // Past the 5h session window but before the provider reset: still cooling.
    const afterSession = now + DEFAULT_SESSION_COOLING_MS + 60_000;
    assert.equal(isAccountExhausted('codex-a', { home, now: () => afterSession }), true);
    assert.equal(
      isAccountExhausted('codex-a', { home, now: () => Date.parse('2026-12-21T22:28:32Z') }),
      false,
    );
    assert.equal(loadExhaustionLedger(home).entries['codex-a']?.expirySource, 'provider');
  });

  it('falls back to fixed tier windows when resetsAt is absent, stale or unparseable', () => {
    const now = Date.parse('2026-12-19T00:00:00Z');
    for (const resetsAt of [undefined, null, '2026-12-18T00:00:00Z', 'soon']) {
      const home = mkdtempSync(path.join(tmpdir(), 'exhaustion-fallback-'));
      const entry = markAccountExhausted({ label: 'codex-a', home, now: () => now, resetsAt });
      assert.equal(Date.parse(entry.expiresAt), now + DEFAULT_SESSION_COOLING_MS, String(resetsAt));
      assert.equal(entry.expirySource, 'fixed');
    }
    assert.equal(providerResetExpiry('2026-12-19T00:00:01Z', now), '2026-12-19T00:00:01.000Z');
    assert.equal(providerResetExpiry('2026-12-19T00:00:00Z', now), null);
  });

  it('escalated re-exhaustion still prefers the provider reset over the 7d window', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'exhaustion-reset-extended-'));
    const now = 1_000_000;
    markAccountExhausted({ label: 'codex-a', home, now: () => now });
    const later = now + DEFAULT_SESSION_COOLING_MS + 1;
    const reset = new Date(later + 3_600_000).toISOString();
    const again = markAccountExhausted({
      label: 'codex-a',
      home,
      now: () => later,
      resetsAt: reset,
    });
    assert.equal(again.tier, 'extended');
    assert.equal(again.expiresAt, reset);
    assert.notEqual(Date.parse(again.expiresAt), later + DEFAULT_EXTENDED_COOLING_MS);
  });

  it('keys canonical account identities alongside local labels so sibling nodes fence immediately', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'exhaustion-identity-'));
    const now = Date.parse('2026-12-25T10:00:00.000Z');
    const resetsAt = '2026-12-26T15:00:00.000Z';
    markAccountExhausted({
      label: 'ambient',
      provider: 'claude',
      accountIdentities: ['claude:org-shared', 'claude:abreton@siteed.net'],
      resetsAt,
      home,
      now: () => now,
    });
    // A sibling node with a different local label still fences by canonical orgId or email until resetsAt.
    assert.equal(
      isAccountExhausted('macpro-seat', {
        home,
        provider: 'claude',
        accountIdentity: 'claude:org-shared',
        now: () => now + 60_000,
      }),
      true,
    );
    assert.equal(
      isAccountExhausted('biggy-seat', {
        home,
        provider: 'claude',
        accountIdentity: 'claude:abreton@siteed.net',
        now: () => now + 60_000,
      }),
      true,
    );
    // Clears automatically once resetsAt passes.
    assert.equal(
      isAccountExhausted('macpro-seat', {
        home,
        provider: 'claude',
        accountIdentity: 'claude:org-shared',
        now: () => Date.parse(resetsAt) + 1,
      }),
      false,
    );
  });

  it('never shortens an active weekly fence when a shorter 5h exhaustion arrives later', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'exhaustion-preserve-weekly-'));
    const now = Date.parse('2026-12-25T10:00:00.000Z');
    const weeklyReset = '2026-12-30T15:00:00.000Z';
    const sessionReset = '2026-12-25T15:00:00.000Z';
    markAccountExhausted({
      label: 'claude:org-shared',
      provider: 'claude',
      accountIdentities: ['claude:org-shared', 'claude:abreton@siteed.net'],
      resetsAt: weeklyReset,
      home,
      now: () => now,
    });
    const updated = markAccountExhausted({
      label: 'claude:org-shared',
      provider: 'claude',
      accountIdentities: ['claude:org-shared', 'claude:abreton@siteed.net'],
      resetsAt: sessionReset,
      home,
      now: () => now + 60_000,
    });
    assert.equal(updated.expiresAt, weeklyReset);
    const ledger = loadExhaustionLedger(home);
    assert.equal(ledger.entries['claude:org-shared']?.expiresAt, weeklyReset);
    assert.equal(ledger.entries['claude:abreton@siteed.net']?.expiresAt, weeklyReset);

    // An authoritative provider reset replaces an earlier fixed fallback estimate even if shorter.
    const fixedHome = mkdtempSync(path.join(tmpdir(), 'exhaustion-fixed-override-'));
    const fixed = markAccountExhausted({
      label: 'claude:org-fixed',
      provider: 'claude',
      home: fixedHome,
      now: () => now,
    });
    assert.equal(fixed.expirySource, 'fixed');
    const shortProvider = new Date(now + 30 * 60_000).toISOString();
    const replaced = markAccountExhausted({
      label: 'claude:org-fixed',
      provider: 'claude',
      resetsAt: shortProvider,
      home: fixedHome,
      now: () => now + 10_000,
    });
    assert.equal(replaced.expirySource, 'provider');
    assert.equal(replaced.expiresAt, shortProvider);
  });

  it('drops malformed non-object entries when loading or querying the ledger', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'exhaustion-malformed-'));
    const now = Date.parse('2026-12-25T12:00:00.000Z');
    const validReset = '2026-12-26T15:00:00.000Z';
    writeFileSync(
      exhaustionLedgerPath(home),
      JSON.stringify({
        version: 1,
        entries: {
          badNull: null,
          badShape: { label: 'broken' },
          valid: {
            label: 'claude:org-ok',
            provider: 'claude',
            accountIdentity: 'claude:org-ok',
            tier: 'session',
            exhaustedAt: '2026-12-25T11:00:00.000Z',
            expiresAt: validReset,
          },
        },
      }),
      'utf8',
    );
    const loaded = loadExhaustionLedger(home);
    assert.deepEqual(Object.keys(loaded.entries), ['valid']);
    const rawInMemory = JSON.parse(
      JSON.stringify({
        version: 1,
        entries: {
          ...loaded.entries,
          injected: null,
        },
      }),
    );
    const hit = findActiveExhaustion(['claude:org-ok'], {
      provider: 'claude',
      ledger: rawInMemory,
      now: () => now,
    });
    assert.equal(hit?.expiresAt, validReset);

    // Strict mode throws on corrupt or empty files so snapshot probes retain existing fences; default stays fail-open.
    const corruptHome = mkdtempSync(path.join(tmpdir(), 'exhaustion-corrupt-'));
    writeFileSync(exhaustionLedgerPath(corruptHome), '{not valid json', 'utf8');
    assert.deepEqual(loadExhaustionLedger(corruptHome), { version: 1, entries: {} });
    assert.throws(() => loadExhaustionLedger(corruptHome, { strict: true }));
    writeFileSync(exhaustionLedgerPath(corruptHome), '   ', 'utf8');
    assert.deepEqual(loadExhaustionLedger(corruptHome), { version: 1, entries: {} });
    assert.throws(() => loadExhaustionLedger(corruptHome, { strict: true }));
  });
});

describe('quota pools of one account', () => {
  const GEMINI = 'Gemini Models';
  const CLAUDE = 'Claude and GPT models';
  const pools = [GEMINI, CLAUDE];
  const identity = 'antigravity:ann@example.test';
  const now = () => Date.parse('2026-12-19T00:00:00Z');

  it('a spent pool blocks its own models only, until every pool is spent', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'exhaustion-pools-'));
    const spend = (group: string) =>
      markAccountExhausted({
        label: identity,
        provider: 'antigravity',
        accountIdentities: [identity],
        group,
        pools,
        resetsAt: '2026-12-19T02:00:00Z',
        home,
        now,
      });
    const blocked = (group?: string) =>
      findActiveExhaustion([identity], {
        provider: 'antigravity',
        ledger: loadExhaustionLedger(home),
        now,
        ...(group ? { group } : {}),
      }) !== undefined;
    spend(GEMINI);
    assert.deepEqual([blocked(GEMINI), blocked(CLAUDE), blocked()], [true, false, false]);
    spend(CLAUDE);
    assert.deepEqual([blocked(GEMINI), blocked(CLAUDE), blocked()], [true, true, true]);
  });

  it('a fence on the whole account blocks every pool', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'exhaustion-whole-'));
    markAccountExhausted({ label: identity, provider: 'antigravity', home, now });
    assert.ok(
      findActiveExhaustion([identity], {
        provider: 'antigravity',
        ledger: loadExhaustionLedger(home),
        now,
        group: CLAUDE,
      }),
    );
  });
});
