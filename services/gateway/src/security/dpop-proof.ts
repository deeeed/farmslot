// RFC 9449 proofs, checked without I/O or state (ADR-087). ES256 only.
import { createHash, createPublicKey, verify } from 'node:crypto';

import { isRecord } from '@farmslot/protocol';
import { SHA256_BASE64URL } from '@farmslot/protocol/dpop';

import { GatewayMethodError } from '../core/method-error.js';

export const MAX_DPOP_PROOF_BYTES = 4096;
const MAX_JTI_LENGTH = 128;
const SEGMENT = /^[A-Za-z0-9_-]+$/u;
/** JWK members that carry private or symmetric key material (RFC 7518 section 6). */
const PRIVATE_JWK_FIELDS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'];

export interface DpopProof {
  /** RFC 7638 SHA-256 thumbprint of the key that signed it. */
  jkt: string;
  jti: string;
  htm: string;
  htu: string;
  nonce: string;
  ath?: string;
  rpc?: string;
}

/** Where a proof is being presented. */
export interface DpopTarget {
  htm: 'GET' | 'POST';
  path: string;
  /** The request's `Host` header. */
  host: string | undefined;
  /** The WebSocket method; an HTTP request has none. */
  rpc?: string;
}

export function invalidProof(detail: string): GatewayMethodError {
  return new GatewayMethodError(
    'AUTH_DPOP_INVALID',
    `The device key proof was refused: ${detail}.`,
  );
}

export function sha256Base64Url(text: string): string {
  return createHash('sha256').update(text).digest('base64url');
}

/** RFC 7638: the required members only, in lexicographic order. */
export function jwkThumbprint(x: string, y: string): string {
  return sha256Base64Url(JSON.stringify({ crv: 'P-256', kty: 'EC', x, y }));
}

function decodeJson(segment: string, name: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw invalidProof(`its ${name} is not JSON`);
  }
  if (!isRecord(value)) throw invalidProof(`its ${name} is not an object`);
  return value;
}

/** The signing key's coordinates, or a refusal for anything but a public P-256 key. */
function publicCoordinates(header: Record<string, unknown>): { x: string; y: string } {
  if (header.typ !== 'dpop+jwt') throw invalidProof('its type is not dpop+jwt');
  if (header.alg !== 'ES256') throw invalidProof('its algorithm is not ES256');
  // RFC 7515 section 4.1.11: extensions this gateway does not know may not be ignored.
  if ('crit' in header) throw invalidProof('it names critical extensions');
  const { jwk } = header;
  if (!isRecord(jwk) || jwk.kty !== 'EC' || jwk.crv !== 'P-256')
    throw invalidProof('its key is not a P-256 key');
  if (PRIVATE_JWK_FIELDS.some((field) => field in jwk))
    throw invalidProof('it contains private key material');
  const { x, y } = jwk;
  if (typeof x !== 'string' || typeof y !== 'string' || !isCoordinate(x) || !isCoordinate(y))
    throw invalidProof('its key coordinates are malformed');
  return { x, y };
}

/** 32 bytes in their one canonical spelling, so one key has one thumbprint. */
function isCoordinate(value: string): boolean {
  return (
    SHA256_BASE64URL.test(value) && Buffer.from(value, 'base64url').toString('base64url') === value
  );
}

/** Shape and signature. The caller still checks what the proof was made for. */
export function verifyDpopProof(compact: unknown): DpopProof {
  if (typeof compact !== 'string' || Buffer.byteLength(compact) > MAX_DPOP_PROOF_BYTES)
    throw invalidProof('it is missing or too large');
  const parts = compact.split('.');
  if (parts.length !== 3 || !parts.every((part) => SEGMENT.test(part)))
    throw invalidProof('it is not a compact JWT');
  const [header, payload, signature] = parts;
  const { x, y } = publicCoordinates(decodeJson(header, 'header'));
  let verified: boolean;
  try {
    verified = verify(
      'sha256',
      Buffer.from(`${header}.${payload}`),
      {
        key: createPublicKey({ key: { kty: 'EC', crv: 'P-256', x, y }, format: 'jwk' }),
        dsaEncoding: 'ieee-p1363',
      },
      Buffer.from(signature, 'base64url'),
    );
  } catch {
    // OpenSSL throws for a point off the curve: a bad key, so a bad proof.
    throw invalidProof('its key is not a valid P-256 key');
  }
  if (!verified) throw invalidProof('its signature does not verify');
  const { jti, iat, htm, htu, nonce, ath, rpc } = decodeJson(payload, 'payload');
  if (typeof jti !== 'string' || !jti || jti.length > MAX_JTI_LENGTH)
    throw invalidProof('it has no usable jti');
  // Freshness comes from the nonce: a phone's clock may be wrong.
  if (!Number.isSafeInteger(iat)) throw invalidProof('it has no integer iat');
  if (typeof htm !== 'string' || typeof htu !== 'string') throw invalidProof('it names no request');
  if (ath !== undefined && typeof ath !== 'string') throw invalidProof('its ath is malformed');
  if (rpc !== undefined && typeof rpc !== 'string') throw invalidProof('its rpc is malformed');
  return {
    jkt: jwkThumbprint(x, y),
    jti,
    htm,
    htu,
    // A missing nonce gets the same answer as an old one: a fresh nonce to sign.
    nonce: typeof nonce === 'string' ? nonce : '',
    ...(ath === undefined ? {} : { ath }),
    ...(rpc === undefined ? {} : { rpc }),
  };
}

/**
 * The proof was made for exactly this request. The scheme is ignored, because a proxy such as
 * Tailscale Serve ends TLS before the gateway.
 */
export function assertDpopTarget(proof: DpopProof, target: DpopTarget): void {
  if (proof.htm !== target.htm) throw invalidProof('it is for another HTTP method');
  if (proof.rpc !== target.rpc) throw invalidProof('it is for another gateway method');
  if (!URL.canParse(proof.htu)) throw invalidProof('it names no valid URL');
  const url = new URL(proof.htu);
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw invalidProof('it names no plain HTTP URL');
  if (url.pathname !== target.path) throw invalidProof('it is for another address');
  // Parsed under the proof's scheme, so both sides drop the same default port.
  const received = `${url.protocol}//${target.host ?? ''}`;
  // Only a host and port: a URL parser would also drop user information or a path.
  if (
    !target.host ||
    /[^A-Za-z0-9.:[\]_-]/u.test(target.host) ||
    !URL.canParse(received) ||
    new URL(received).host !== url.host
  )
    throw invalidProof('it is for another host');
}

/** `ath` names the token or ticket presented with the proof, or is absent when there is none. */
export function assertDpopCredential(proof: DpopProof, credential: string | undefined): void {
  const expected = credential === undefined ? undefined : sha256Base64Url(credential);
  // Both sides are hashes of a value the caller itself presented, so timing shows nothing.
  if (proof.ath !== expected) throw invalidProof('it is for another credential');
}
