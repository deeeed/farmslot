// Pairing codes: single-use, short-lived and held only in memory.
import { randomBytes } from 'node:crypto';

import {
  isPairingCreateSelfParams,
  type PairingAuthority,
  type PairingCreateResult,
  type PairingCreateSelfParams,
  type Principal,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';

export interface PairingRecord {
  code: string;
  gatewayUrl: string;
  profileName: string;
  expiresAtMs: number;
  authority: PairingAuthority;
  principalGeneration?: number;
}

const pairings = new Map<string, PairingRecord>();
const DEFAULT_TTL_SECONDS = 120;
const MAX_TTL_SECONDS = 600;

/** Pairs one more device of the caller. The person comes from the connection, never the request. */
export function pairingCreateSelf(value: unknown, caller: Principal): PairingCreateResult {
  if (!isPairingCreateSelfParams(value))
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      'pairing.createSelf takes only gatewayUrl, profileName and ttlSeconds: it pairs your own devices.',
    );
  if (caller.subject.type !== 'person')
    throw new GatewayMethodError('AUTH_PERSON_REQUIRED', 'Only a person can pair their devices.');
  return issuePairing(
    value,
    { kind: 'existing-principal', principalId: caller.id },
    caller.generation ?? 0,
  );
}

export function issuePairing(
  params: PairingCreateSelfParams,
  authority: PairingAuthority,
  principalGeneration: number | undefined,
): PairingCreateResult {
  if (typeof params.gatewayUrl !== 'string') {
    throw new Error('pairing.create requires gatewayUrl');
  }
  const gatewayUrl = params.gatewayUrl.trim();
  if (!gatewayUrl.startsWith('ws://') && !gatewayUrl.startsWith('wss://')) {
    throw new Error('pairing.create requires gatewayUrl starting with ws:// or wss://');
  }
  const requestedTtl = Number(params.ttlSeconds ?? DEFAULT_TTL_SECONDS);
  if (!Number.isFinite(requestedTtl)) throw new Error('pairing.create ttlSeconds must be numeric');
  const ttlSeconds = Math.min(Math.max(requestedTtl, 30), MAX_TTL_SECONDS);
  const code = randomBytes(24).toString('base64url');
  const expiresAtMs = Date.now() + ttlSeconds * 1000;
  const profileName = params.profileName?.trim() || 'Farmslot Remote';
  pairings.set(code, {
    code,
    gatewayUrl,
    profileName,
    expiresAtMs,
    authority,
    ...(principalGeneration !== undefined ? { principalGeneration } : {}),
  });
  pruneExpiredPairings();
  return {
    url: gatewayUrl,
    code,
    profileName,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

export function forgetPairing(code: string): void {
  pairings.delete(code);
}

/** Gives a claimed code back after a failure that says nothing about the code. */
export function restorePairing(record: PairingRecord): void {
  pairings.set(record.code, record);
}

export function livePairingRecord(value: unknown): PairingRecord {
  if (typeof value !== 'string' || !value.trim())
    throw new GatewayMethodError('PAIRING_FAILED', 'Pairing requires a code.');
  const code = value.trim();
  const record = pairings.get(code);
  if (!record || record.expiresAtMs <= Date.now()) {
    pairings.delete(code);
    throw new GatewayMethodError('PAIRING_FAILED', 'Pairing code is invalid or expired');
  }
  return record;
}

function pruneExpiredPairings(): void {
  const now = Date.now();
  for (const [code, record] of pairings) {
    if (record.expiresAtMs <= now) pairings.delete(code);
  }
}
