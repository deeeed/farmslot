import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, type JsonWebKey, sign } from 'node:crypto';
import test from 'node:test';

import {
  assertDpopCredential,
  assertDpopTarget,
  type DpopTarget,
  jwkThumbprint,
  MAX_DPOP_PROOF_BYTES,
  verifyDpopProof,
} from './dpop-proof.js';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const { x, y } = publicKey.export({ format: 'jwk' });
assert(x && y);
const JWK: JsonWebKey = { kty: 'EC', crv: 'P-256', x, y };
const HEADER = { typ: 'dpop+jwt', alg: 'ES256', jwk: JWK };
const CLAIMS = {
  jti: 'proof-1',
  iat: 1_790_000_000,
  htm: 'GET',
  htu: 'https://farm.example/ws',
  nonce: 'server-nonce',
  rpc: 'auth.connect',
};
const TARGET: DpopTarget = {
  htm: 'GET',
  path: '/ws',
  host: 'farm.example',
  rpc: 'auth.connect',
};

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

function proof(claims: object = {}, header: object = {}): string {
  const input = `${encode({ ...HEADER, ...header })}.${encode({ ...CLAIMS, ...claims })}`;
  const signature = sign('sha256', Buffer.from(input), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return `${input}.${signature.toString('base64url')}`;
}

const refused = (message: RegExp) => (error: unknown) => {
  assert(error instanceof Error && 'code' in error);
  assert.equal(error.code, 'AUTH_DPOP_INVALID');
  assert.match(error.message, message);
  return true;
};

test('the thumbprint matches the example in RFC 9449 section 6.1', () => {
  assert.equal(
    jwkThumbprint(
      'l8tFrhx-34tV3hRICRDY9zCkDlpBhF42UQUfWVAWBFs',
      '9VE4jf_Ok_o64zbTTlcuNJajHmt6v9TDVrU0CdvGRDA',
    ),
    '0ZcOCORZNYy-DWpqq30jZyJGHTN0d2HglBV3uiguA4I',
  );
});

test('a signed proof yields its claims and its key, and a missing nonce reads as none', () => {
  assert.deepEqual(verifyDpopProof(proof({ ath: 'hash' })), {
    jkt: jwkThumbprint(x, y),
    jti: 'proof-1',
    htm: 'GET',
    htu: 'https://farm.example/ws',
    nonce: 'server-nonce',
    rpc: 'auth.connect',
    ath: 'hash',
  });
  assert.equal(verifyDpopProof(proof({ nonce: undefined })).nonce, '');
});

test('a proof that is not a compact ES256 JWT over a public P-256 key is refused', () => {
  const { d } = privateKey.export({ format: 'jwk' });
  const other = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({
    format: 'jwk',
  });
  const good = proof();
  const [header, payload, signature] = good.split('.');
  const der = sign('sha256', Buffer.from(`${header}.${payload}`), privateKey);
  const cases: Array<[string, unknown, RegExp]> = [
    ['missing', undefined, /missing or too large/],
    ['too large', `${good}${'A'.repeat(MAX_DPOP_PROOF_BYTES)}`, /missing or too large/],
    ['two parts', `${header}.${payload}`, /not a compact JWT/],
    ['padded', `${header}.${payload}.${signature}=`, /not a compact JWT/],
    ['header not JSON', `AAAA.${payload}.${signature}`, /header is not JSON/],
    ['another type', proof({}, { typ: 'JWT' }), /not dpop\+jwt/],
    ['no signature algorithm', proof({}, { alg: 'none' }), /not ES256/],
    ['a symmetric algorithm', proof({}, { alg: 'HS256' }), /not ES256/],
    ['critical extensions', proof({}, { crit: ['b64'] }), /critical extensions/],
    ['another curve', proof({}, { jwk: { ...JWK, crv: 'P-384' } }), /not a P-256 key/],
    ['the private key', proof({}, { jwk: { ...JWK, d } }), /private key material/],
    ['a symmetric key', proof({}, { jwk: { ...JWK, k: 'secret' } }), /private key material/],
    ['a short coordinate', proof({}, { jwk: { ...JWK, x: 'AAAA' } }), /coordinates are malformed/],
    ['a point off the curve', proof({}, { jwk: { ...JWK, y: x } }), /not a valid P-256 key/],
    ['a key that did not sign', proof({}, { jwk: other }), /signature does not verify/],
    ['a DER signature', `${header}.${payload}.${der.toString('base64url')}`, /does not verify/],
    ['changed claims', `${header}.${encode({ ...CLAIMS, jti: 'x' })}.${signature}`, /not verify/],
    ['no jti', proof({ jti: '' }), /no usable jti/],
    ['a long jti', proof({ jti: 'j'.repeat(129) }), /no usable jti/],
    ['a fractional iat', proof({ iat: 1.5 }), /no integer iat/],
    ['no htu', proof({ htu: undefined }), /names no request/],
    ['a malformed ath', proof({ ath: 1 }), /ath is malformed/],
    ['a malformed rpc', proof({ rpc: null }), /rpc is malformed/],
  ];
  for (const [name, compact, message] of cases)
    assert.throws(() => verifyDpopProof(compact), refused(message), name);
});

test('a proof fits only the request it names; TLS may end before the gateway', () => {
  const check = (claims: object, target: Partial<DpopTarget> = {}) =>
    assertDpopTarget(verifyDpopProof(proof(claims)), { ...TARGET, ...target });
  check({});
  check({ htu: 'http://farm.example/ws' });
  check({ htu: 'https://FARM.example:443/ws' });
  check({ htu: 'http://farm.example:7777/ws' }, { host: 'farm.example:7777' });
  check({ htm: 'POST', rpc: undefined }, { htm: 'POST', rpc: undefined });
  const cases: Array<[object, Partial<DpopTarget>, RegExp]> = [
    [{ htm: 'POST' }, {}, /another HTTP method/],
    [{ rpc: 'auth.session.exchange' }, {}, /another gateway method/],
    [{ rpc: undefined }, {}, /another gateway method/],
    [{}, { rpc: undefined }, /another gateway method/],
    [{ htu: 'not a url' }, {}, /no valid URL/],
    [{ htu: 'wss://farm.example/ws' }, {}, /no plain HTTP URL/],
    [{ htu: 'https://farm.example/ws?token=x' }, {}, /no plain HTTP URL/],
    [{ htu: 'https://user@farm.example/ws' }, {}, /no plain HTTP URL/],
    [{ htu: 'https://farm.example/api/auth/ws-ticket' }, {}, /another address/],
    [{ htu: 'https://other.example/ws' }, {}, /another host/],
    [{ htu: 'https://farm.example:8443/ws' }, {}, /another host/],
    [{}, { host: undefined }, /another host/],
    [{}, { host: 'user@farm.example' }, /another host/],
    [{}, { host: 'farm.example/other' }, /another host/],
  ];
  for (const [claims, target, message] of cases)
    assert.throws(() => check(claims, target), refused(message), JSON.stringify(claims));
});

test('ath names exactly the presented credential, or is absent without one', () => {
  const ath = createHash('sha256').update('fst_ticket').digest('base64url');
  const bound = verifyDpopProof(proof({ ath }));
  const free = verifyDpopProof(proof());
  assertDpopCredential(bound, 'fst_ticket');
  assertDpopCredential(free, undefined);
  assert.throws(() => assertDpopCredential(bound, 'fst_other'), refused(/another credential/));
  assert.throws(() => assertDpopCredential(free, 'fst_ticket'), refused(/another credential/));
  assert.throws(() => assertDpopCredential(bound, undefined), refused(/another credential/));
});
