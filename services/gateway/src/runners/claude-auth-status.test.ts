import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { formatClaudeAuthLoginMethod, parseClaudeAuthStatusJson } from './claude-auth-status.js';

describe('parseClaudeAuthStatusJson', () => {
  it('extracts email and subscription from claude auth status json', () => {
    const raw = JSON.stringify({
      loggedIn: true,
      authMethod: 'claude.ai',
      apiProvider: 'firstParty',
      email: 'deeeed@gmail.com',
      orgId: '68dbc4aa-d442-40e9-82bd-2a3fff330aa7',
      orgName: "deeeed@gmail.com's Organization",
      subscriptionType: 'max',
    });
    const parsed = parseClaudeAuthStatusJson(raw);
    assert.equal(parsed.loggedIn, true);
    assert.equal(parsed.email, 'deeeed@gmail.com');
    assert.equal(parsed.subscriptionType, 'max');
    assert.equal(parsed.authMethod, 'claude.ai');
    assert.equal(parsed.orgName, "deeeed@gmail.com's Organization");
    assert.equal(parsed.error, undefined);
  });

  it('fail-opens on garbage', () => {
    const parsed = parseClaudeAuthStatusJson('not json');
    assert.equal(parsed.loggedIn, false);
    assert.equal(parsed.email, null);
    assert.equal(parsed.error, 'unparseable');
  });

  it('handles logged-out payload without letting cached email mask signed-out state', () => {
    const parsed = parseClaudeAuthStatusJson(
      JSON.stringify({ loggedIn: false, email: 'cached@example.com', orgId: 'org-cached' }),
    );
    assert.equal(parsed.loggedIn, false);
    assert.equal(parsed.email, null);
    assert.equal(parsed.orgId, null);
    assert.equal(parsed.authHealth, 'signed_out');
  });

  it('derives authHealth from loginExpiresAt (ok, expiring_soon, expired)', () => {
    const nowMs = Date.parse('2026-12-25T12:00:00.000Z');
    const ok = parseClaudeAuthStatusJson(
      JSON.stringify({
        loggedIn: true,
        email: 'a@b.com',
        orgId: 'org-1',
        loginExpiresAt: '2027-01-16T14:55:49.913Z',
      }),
      nowMs,
    );
    assert.equal(ok.authHealth, 'ok');
    assert.equal(ok.orgId, 'org-1');
    assert.equal(ok.loginExpiresAt, '2027-01-16T14:55:49.913Z');

    const expiring = parseClaudeAuthStatusJson(
      JSON.stringify({
        loggedIn: true,
        email: 'a@b.com',
        loginExpiresAt: '2026-12-26T06:00:00.000Z',
      }),
      nowMs,
    );
    assert.equal(expiring.authHealth, 'expiring_soon');

    const expired = parseClaudeAuthStatusJson(
      JSON.stringify({
        loggedIn: true,
        email: 'a@b.com',
        loginExpiresAt: '2026-12-25T11:00:00.000Z',
      }),
      nowMs,
    );
    assert.equal(expired.authHealth, 'expired');
  });
});

describe('formatClaudeAuthLoginMethod', () => {
  it('joins plan and auth method', () => {
    assert.equal(
      formatClaudeAuthLoginMethod({
        loggedIn: true,
        email: 'a@b.com',
        subscriptionType: 'max',
        authMethod: 'claude.ai',
        orgName: null,
      }),
      'max · claude.ai',
    );
  });
});
