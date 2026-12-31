// Key-bound person sessions (ADR-087): the wire shapes both sides share, and how a client signs.
import { isRecord } from './recipe/common.js';

export const DPOP_DISCOVERY_PATH = '/api/auth/dpop';
export const DPOP_REFRESH_PATH = '/api/auth/session/refresh';
export const DPOP_TICKET_PATH = '/api/auth/ws-ticket';
/** A WebSocket proof names this path, whatever path the socket itself used. */
export const DPOP_WS_PATH = '/ws';
/** A SHA-256 in base64url: a token hash, or the RFC 7638 thumbprint of a public key. */
export const SHA256_BASE64URL = /^[A-Za-z0-9_-]{43}$/u;

export type GatewayDpopMode = 'off' | 'optional' | 'required';

/** `GET /api/auth/dpop`. Older gateways, and `off`, answer 404. */
export interface GatewayDpopDiscovery {
  version: 1;
  instance: string;
  mode: Exclude<GatewayDpopMode, 'off'>;
  algs: ['ES256'];
  nonce: string;
  nonceExpiresInMs: number;
}

export interface GatewayWsTicket {
  version: 1;
  ticket: string;
  ticketExpiresInMs: number;
  nonce: string;
}

/** What one proof states. The signer adds `jti` and `iat`, and hashes `credential` into `ath`. */
export interface DpopClaims {
  htm: 'GET' | 'POST';
  htu: string;
  nonce: string;
  /** The WebSocket method; an HTTP proof has none. */
  rpc?: string;
  /** The token or ticket presented with the proof. */
  credential?: string;
}

export interface DpopSigner {
  /** A compact ES256 JWT, as RFC 9449 describes it. */
  sign(claims: DpopClaims): Promise<string>;
}

/** What a platform's key store offers. Every string is base64url without padding. */
export interface DpopKey {
  x: string;
  y: string;
  /** 16 random bytes. */
  randomId(): string;
  sha256(text: string): Promise<string>;
  /** The 64-byte `r || s` signature of the text's SHA-256. */
  sign(text: string): Promise<string>;
}

/** Proof JSON is ASCII: URLs arrive percent-encoded and every other value is base64url. */
function encodeJson(value: unknown): string {
  return base64Url(btoa(JSON.stringify(value)));
}

function base64Url(base64: string): string {
  return base64.replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

export function dpopSigner(key: DpopKey): DpopSigner {
  const header = encodeJson({
    typ: 'dpop+jwt',
    alg: 'ES256',
    jwk: { kty: 'EC', crv: 'P-256', x: key.x, y: key.y },
  });
  return {
    async sign({ credential, ...claims }) {
      const payload = encodeJson({
        jti: key.randomId(),
        iat: Math.floor(Date.now() / 1000),
        ...claims,
        ...(credential === undefined ? {} : { ath: await key.sha256(credential) }),
      });
      const input = `${header}.${payload}`;
      return `${input}.${await key.sign(input)}`;
    },
  };
}

/** `CryptoKey` under both the DOM and the Node typings. */
type WebCryptoKey = Parameters<typeof globalThis.crypto.subtle.sign>[1];

export interface WebCryptoDpopKeyPair {
  publicKey: WebCryptoKey;
  privateKey: WebCryptoKey;
}

function bytesToBase64Url(bytes: ArrayBuffer | Uint8Array): string {
  return base64Url(btoa(String.fromCharCode(...new Uint8Array(bytes))));
}

/** A P-256 pair in WebCrypto, whose private half may be non-extractable. */
export async function webCryptoDpopKey(pair: WebCryptoDpopKeyPair): Promise<DpopKey> {
  const { subtle } = globalThis.crypto;
  const { x, y } = await subtle.exportKey('jwk', pair.publicKey);
  if (!x || !y) throw new Error('This device key is not a P-256 key.');
  const bytes = (text: string) => new TextEncoder().encode(text);
  return {
    x,
    y,
    randomId: () => bytesToBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(16))),
    sha256: async (text) => bytesToBase64Url(await subtle.digest('SHA-256', bytes(text))),
    // WebCrypto already returns r || s.
    sign: async (text) =>
      bytesToBase64Url(
        await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, bytes(text)),
      ),
  };
}

/**
 * Whole-shape check. A client sends no token to an HTTP origin before this passes: some proxies
 * send only `/ws` to Farmslot and everything else to another app.
 */
export function parseGatewayDpopDiscovery(value: unknown): GatewayDpopDiscovery | null {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    typeof value.instance !== 'string' ||
    !value.instance ||
    (value.mode !== 'optional' && value.mode !== 'required') ||
    !Array.isArray(value.algs) ||
    value.algs.length !== 1 ||
    value.algs[0] !== 'ES256' ||
    typeof value.nonce !== 'string' ||
    !value.nonce ||
    typeof value.nonceExpiresInMs !== 'number' ||
    !(value.nonceExpiresInMs > 0)
  )
    return null;
  return {
    version: 1,
    instance: value.instance,
    mode: value.mode,
    algs: ['ES256'],
    nonce: value.nonce,
    nonceExpiresInMs: value.nonceExpiresInMs,
  };
}

export function parseGatewayWsTicket(value: unknown): GatewayWsTicket | null {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    typeof value.ticket !== 'string' ||
    !value.ticket.startsWith('fst_') ||
    typeof value.ticketExpiresInMs !== 'number' ||
    !(value.ticketExpiresInMs > 0) ||
    typeof value.nonce !== 'string' ||
    !value.nonce
  )
    return null;
  return {
    version: 1,
    ticket: value.ticket,
    ticketExpiresInMs: value.ticketExpiresInMs,
    nonce: value.nonce,
  };
}
