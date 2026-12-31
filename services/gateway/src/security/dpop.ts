// Key-bound person sessions (ADR-087): the gateway's shared state and the order of its checks.
import { randomUUID } from 'node:crypto';

import type { PersonSessionRecord, SessionKeyProof } from '@farmslot/credential-store';
import type { PersonDeviceKind } from '@farmslot/protocol';
import { DPOP_WS_PATH, type GatewayDpopMode } from '@farmslot/protocol/dpop';

import { GatewayMethodError } from '../core/method-error.js';
import { pairingCandidates } from '../fleet/pairing.js';

import {
  assertDpopCredential,
  assertDpopTarget,
  type DpopProof,
  type DpopTarget,
  verifyDpopProof,
} from './dpop-proof.js';
import { DpopNonces, DpopReplayCache, type MonotonicClock, monotonicNow } from './dpop-replay.js';
import { WsTicketStore } from './ws-tickets.js';

const MODE_ENV = 'FARMSLOT_GATEWAY_DPOP';
const MODES: readonly GatewayDpopMode[] = ['off', 'optional', 'required'];
const SECURE_URL_LIFETIME_MS = 60_000;

export interface GatewayDpop {
  readonly mode: GatewayDpopMode;
  /** Names this process: a restart forgets every nonce, proof and ticket. */
  readonly instance: string;
  readonly nonces: DpopNonces;
  readonly replay: DpopReplayCache;
  readonly tickets: WsTicketStore;
  /** Where a browser finds this gateway over HTTPS, or null. */
  secureUrl(): Promise<string | null>;
}

export function gatewayDpopMode(env: NodeJS.ProcessEnv): GatewayDpopMode {
  const configured = env[MODE_ENV]?.trim() || 'optional';
  const mode = MODES.find((candidate) => candidate === configured);
  // A misspelled `required` must not start a gateway that accepts bearer tokens.
  if (!mode) throw new Error(`${MODE_ENV} must be off, optional or required.`);
  return mode;
}

export function createGatewayDpop(
  env: NodeJS.ProcessEnv,
  now: MonotonicClock = monotonicNow,
): GatewayDpop {
  let secure: { url: Promise<string | null>; expiresAt: number } | undefined;
  return {
    mode: gatewayDpopMode(env),
    instance: randomUUID(),
    nonces: new DpopNonces(now),
    replay: new DpopReplayCache(now),
    tickets: new WsTicketStore(now),
    secureUrl() {
      // Unauthenticated callers reach this, and it asks the tailscale CLI.
      if (!secure || secure.expiresAt <= now())
        secure = { url: findSecureUrl(env), expiresAt: now() + SECURE_URL_LIFETIME_MS };
      return secure.url;
    },
  };
}

async function findSecureUrl(env: NodeJS.ProcessEnv): Promise<string | null> {
  const { candidates } = await pairingCandidates({}, { env });
  const found = candidates.find(
    ({ gatewayUrl, servesUi }) => gatewayUrl.startsWith('wss://') && servesUi !== false,
  );
  return found ? new URL(found.gatewayUrl.replace(/^wss/u, 'https')).origin : null;
}

/**
 * Checks 1 to 5 of ADR-087: shape and signature, target, nonce, then the presented credential. The
 * caller then verifies that credential and its key, and spends the proof last, so a stranger
 * cannot fill the replay cache.
 */
export function checkDpopProof(
  dpop: GatewayDpop,
  compact: unknown,
  target: DpopTarget,
  credential?: string,
): DpopProof {
  const proof = verifyDpopProof(compact);
  assertDpopTarget(proof, target);
  if (!dpop.nonces.accepts(proof.nonce))
    throw new GatewayMethodError('AUTH_DPOP_NONCE', 'Sign again with the current nonce.', {
      details: { nonce: dpop.nonces.issue() },
    });
  assertDpopCredential(proof, credential);
  return proof;
}

export function spendDpopProof(dpop: GatewayDpop, proof: DpopProof): void {
  const outcome = dpop.replay.spend(proof.jkt, proof.jti);
  if (outcome === 'replayed')
    throw new GatewayMethodError(
      'AUTH_DPOP_INVALID',
      'The device key proof was refused: it was already used.',
    );
  if (outcome === 'full')
    throw new GatewayMethodError('AUTH_DPOP_BUSY', 'Too many sign-ins at once. Try again shortly.');
}

export function keyProof(dpop: GatewayDpop, proof: DpopProof): SessionKeyProof {
  return { jkt: proof.jkt, spend: () => spendDpopProof(dpop, proof) };
}

/** The target of a proof in a WebSocket frame, whatever path the socket was opened on. */
export function socketTarget(rpc: string, host: string | undefined): DpopTarget {
  return { htm: 'GET', path: DPOP_WS_PATH, host, rpc };
}

/** A proof in a WebSocket frame that presents no token or ticket of its own. */
export function socketKeyProof(
  dpop: GatewayDpop,
  compact: unknown,
  rpc: string,
  host: string | undefined,
): SessionKeyProof {
  return keyProof(dpop, checkDpopProof(dpop, compact, socketTarget(rpc, host)));
}

/**
 * `required` mode's refusal of a sign-in without a key. Its code is not `AUTH_SESSION_ENDED`, on
 * which shipped clients delete the saved session.
 */
export async function keyRequired(
  dpop: GatewayDpop,
  deviceKind: PersonDeviceKind,
): Promise<GatewayMethodError> {
  return new GatewayMethodError('AUTH_DPOP_REQUIRED', await requiredMessage(dpop, deviceKind));
}

async function requiredMessage(dpop: GatewayDpop, deviceKind: PersonDeviceKind): Promise<string> {
  if (deviceKind === 'companion') return 'Update Companion to sign in to this gateway.';
  if (deviceKind === 'cli')
    return 'This gateway needs a sign-in bound to this device. Update farmslot, then run: farmslot login';
  const url = await dpop.secureUrl();
  return url
    ? `This gateway needs a sign-in bound to this browser, which works only over HTTPS. Open ${url}`
    : 'This gateway needs a sign-in bound to this browser. Open Command Center over HTTPS or on localhost, and reload it if it was already open there.';
}

/** An access token alone authenticates a socket only for an unbound session, and not in `required`. */
export async function assertBearerSession(
  dpop: GatewayDpop,
  session: PersonSessionRecord | undefined,
): Promise<void> {
  if (session?.dpopJkt !== undefined)
    throw new GatewayMethodError(
      'AUTH_DPOP_REQUIRED',
      'This sign-in is bound to a device key. Update or reload this client.',
    );
  if (session && dpop.mode === 'required') throw await keyRequired(dpop, session.deviceKind);
}
