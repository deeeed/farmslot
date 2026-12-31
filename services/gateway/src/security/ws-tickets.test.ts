import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_WS_TICKETS,
  MAX_WS_TICKETS_PER_SESSION,
  WS_TICKET_LIFETIME_MS,
  type WsTicketGrant,
  WsTicketStore,
} from './ws-tickets.js';

const grant = (sessionId = 'session'): WsTicketGrant => ({
  authentication: { kind: 'person-session', sessionId, accessId: 'access' },
  jkt: 'key',
  clientKind: 'ui',
});
const accept = () => {};

function issued(store: WsTicketStore, sessionId?: string): string {
  const ticket = store.issue(grant(sessionId));
  assert(ticket);
  return ticket;
}

test('a ticket is redeemed once', () => {
  const store = new WsTicketStore(() => 0);
  const ticket = issued(store);
  assert.match(ticket, /^fst_[A-Za-z0-9_-]{43}$/);
  assert.equal(store.redeem(ticket, accept)?.authentication.sessionId, 'session');
  assert.equal(store.redeem(ticket, accept), null);
  assert.equal(store.redeem('fst_unknown', accept), null);
});

test('a refused proof leaves the ticket for its owner', () => {
  const store = new WsTicketStore(() => 0);
  const ticket = issued(store);
  assert.throws(
    () =>
      store.redeem(ticket, ({ jkt }) => {
        throw new Error(`not ${jkt}`);
      }),
    /not key/,
  );
  assert(store.redeem(ticket, accept));
});

test('an expired ticket is gone, and gives its place back', () => {
  let now = 0;
  const store = new WsTicketStore(() => now);
  const ticket = issued(store);
  for (let index = 1; index < MAX_WS_TICKETS_PER_SESSION; index++) issued(store);
  assert.equal(store.issue(grant()), null);
  assert(!store.hasRoom('session'));
  assert(store.hasRoom('other'));
  now = WS_TICKET_LIFETIME_MS - 1;
  assert(store.redeem(ticket, accept));
  assert(store.hasRoom('session'), 'use frees a place too');
  now += 1;
  assert.equal(store.redeem(issued(store), accept)?.jkt, 'key');
  for (let index = 0; index < MAX_WS_TICKETS_PER_SESSION; index++) issued(store);
  assert.equal(store.issue(grant()), null);
});

test('the store has one limit over all sessions, and drops no live ticket for it', () => {
  const store = new WsTicketStore(() => 0);
  const first = issued(store, 'session-0');
  for (let index = 1; index < MAX_WS_TICKETS; index++)
    issued(store, `session-${index % (MAX_WS_TICKETS / MAX_WS_TICKETS_PER_SESSION)}`);
  assert.equal(store.issue(grant('one more')), null);
  assert(store.redeem(first, accept));
  issued(store, 'one more');
});
