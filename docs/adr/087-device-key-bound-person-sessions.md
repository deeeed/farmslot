# ADR-087: Device-key-bound person sessions and single-use WebSocket tickets

**Status:** Accepted
**Date:** 2026-12-31
**Owner:** Arthur / Farmslot
**Extends:** [ADR-051](051-principal-and-credential-model.md), which defines principals, credentials and device sessions
**Setting:** `FARMSLOT_GATEWAY_DPOP`, described in [Identity and credentials](../reference/identity-and-credentials.md#device-keys)

## Decision

A person's device session can be bound to a P-256 key that the device creates and keeps. The client proves it holds the key with a DPoP proof (RFC 9449, ES256 only). A bound session opens a WebSocket with a ticket that works once, for 30 seconds, instead of its access token.

A copied token, ticket or proof then opens no socket. It needs the key as well.

## Context

A device session is an access token for one hour and a refresh token for 30 idle days. Both were bearer tokens: whoever copied the refresh token from browser storage, a backup or `gateways.json` had the account until someone noticed. Browsers cannot send headers on a WebSocket upgrade, so the access token went inside the first frame.

## Wire

| Request                          | Proof                                                                | Answer                                          |
| -------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------- |
| `GET /api/auth/dpop`             | None                                                                 | Mode, algorithm and a nonce                     |
| `POST /api/auth/session/refresh` | `DPoP` header, `ath` over the refresh token                          | A new grant and the first ticket                |
| `POST /api/auth/ws-ticket`       | `DPoP` header, `ath` over the token in `Authorization: DPoP <token>` | One more ticket, for a second socket            |
| `auth.session.exchange`          | `dpop` param, no `ath`                                               | A session bound from the start                  |
| `auth.connect`                   | `ticket` and `dpop` params, `ath` over the ticket                    | The usual result; `capabilities.wsTickets` is 1 |

A proof in a frame uses `htm: GET`, the gateway's `/ws` URL as `htu`, and an `rpc` claim that names the method. The gateway compares the host in `htu` with `Host` and ignores the scheme, because a proxy may end TLS first.

The gateway checks shape and signature, then target, nonce, credential hash, the credential itself and its key. It records the proof as used last, so a caller without a valid token cannot fill the replay cache. A refused proof leaves its ticket usable; otherwise anyone who saw a ticket could cancel the sign-in.

## State

- `PersonSessionRecord.dpopJkt` holds the key's thumbprint. The store's schema version does not change. An older gateway ignores the field and keeps it.
- Nonces are a time and an HMAC, valid for 120 seconds on the monotonic clock. Nothing is stored for them.
- Used proofs (130 seconds, 10,000 in total and 600 per key) and tickets (1,024 in total and 16 per session) stay in memory. At a limit the gateway answers 503 or 429 and drops no live entry.
- One gateway runs per home, so memory is enough. A restart forgets all three, and clients fetch a new ticket.

## Clients

A client that holds a bound session never offers its token instead of a ticket, even when the gateway's HTTP routes are missing. Otherwise hiding those routes would be enough to get the token.

| Client         | Key                                                                                                                                |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Command Center | Non-extractable WebCrypto key in IndexedDB, one per gateway. Plain HTTP pages have no WebCrypto and stay unbound                   |
| Companion      | Secure Enclave or Android Keystore, one per app, because one gateway can be saved under several addresses. Needs a new store build |
| CLI            | `gateway-keys.json` (0600) beside `gateways.json`, one per login                                                                   |

Command Center and Companion bind an existing session on its next refresh. The CLI binds only at `farmslot login`: an older CLI that shares `gateways.json` could not use a session that was bound behind its back.

## Migration

`optional` is the default. Clients without a key work as before. `required` refuses person sessions without a key, with `AUTH_DPOP_REQUIRED` and not `AUTH_SESSION_ENDED`, on which shipped clients delete the saved session. Service and node credentials are not affected in any mode.

A gateway should move to `required` only when a Companion build with the signer is in both stores, `farmslot_auth_connects_total` has shown no `person-token` for 30 days, the Desktop release contains the new UI, and every person has an HTTPS address. The unbound path is then removed.

`off` hides the routes and does not unbind anything. Bound clients sign in again and get an unbound session. The same happens after a rollback to an older gateway.

## Limits

- HTTP file, artifact and voice routes still accept a bound session's access token as a bearer token, for at most one hour.
- A proxy that forwards only `/ws` cannot serve bound sessions. Clients detect it and stay unbound.
- The first proof on an unbound session chooses its key. A thief who refreshes first locks out the owner, who then signs in again and can revoke the stolen session. Before, that theft went unnoticed.

## Proof

`scripts/runner-validation/gateway/ws-tickets.mts` runs these claims against compiled gateways over real HTTP and WebSocket connections, including a restart and `required` mode, and searches the logs for every credential it used.
