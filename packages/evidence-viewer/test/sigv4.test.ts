import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { canonicalS3Request, EMPTY_PAYLOAD_SHA256, signS3Request } from '../src/sigv4.js';

// The worked examples AWS publishes for S3 header authentication, with its example key pair.
const credential = {
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
};
const now = new Date('2013-05-24T00:00:00.000Z');
const sign = (method: string, path: string, headers: Record<string, string>, body?: string) =>
  signS3Request({
    method,
    url: new URL(path, 'https://examplebucket.s3.amazonaws.com'),
    headers,
    payloadSha256:
      body === undefined ? EMPTY_PAYLOAD_SHA256 : createHash('sha256').update(body).digest('hex'),
    region: 'us-east-1',
    credential,
    now,
  });

test('the canonical request and signature match the AWS GET Object example', () => {
  const canonical = canonicalS3Request(
    'GET',
    new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
    {
      range: 'bytes=0-9',
      'x-amz-date': '20130524T000000Z',
      'x-amz-content-sha256': EMPTY_PAYLOAD_SHA256,
    },
    EMPTY_PAYLOAD_SHA256,
  );
  assert.equal(
    canonical.text,
    [
      'GET',
      '/test.txt',
      '',
      'host:examplebucket.s3.amazonaws.com',
      'range:bytes=0-9',
      `x-amz-content-sha256:${EMPTY_PAYLOAD_SHA256}`,
      'x-amz-date:20130524T000000Z',
      '',
      'host;range;x-amz-content-sha256;x-amz-date',
      EMPTY_PAYLOAD_SHA256,
    ].join('\n'),
  );
  assert.equal(
    createHash('sha256').update(canonical.text).digest('hex'),
    '7344ae5b7ee6c3e7e6b0fe0640412a37625d1fbfff95c48bbb2dc43964946972',
  );
  assert.equal(
    sign('GET', '/test.txt', { range: 'bytes=0-9' }).authorization,
    'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
  );
});

test('a key with a reserved character signs as in the AWS PUT Object example', () => {
  const headers = {
    date: 'Fri, 24 May 2013 00:00:00 GMT',
    'x-amz-storage-class': 'REDUCED_REDUNDANCY',
  };
  assert.match(
    sign('PUT', '/test$file.text', headers, 'Welcome to Amazon S3.').authorization!,
    /Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd$/u,
  );
});

test('a session token is sent and signed, and the secret key is in no header', () => {
  const headers = signS3Request({
    method: 'HEAD',
    url: new URL('http://127.0.0.1:9000/evidence/pr/blobs/sha256/ab'),
    payloadSha256: EMPTY_PAYLOAD_SHA256,
    region: 'us-east-1',
    credential: { ...credential, sessionToken: 'session' },
    now,
  });
  assert.equal(headers['x-amz-security-token'], 'session');
  assert.match(
    headers.authorization!,
    /SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token,/u,
  );
  assert.ok(!JSON.stringify(headers).includes(credential.secretAccessKey));
});
