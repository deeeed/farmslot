// Any S3 API over plain HTTP: AWS by region, R2 and MinIO by endpoint. `HeadObject` and
// `PutObject` are all a publication needs, so no AWS SDK ships here.
import { createHash } from 'node:crypto';

import type { EvidenceS3Sink } from '@farmslot/protocol';

import {
  assertObjectKey,
  type EvidenceObjectStore,
  refuseResponse,
  REQUEST_TIMEOUT_MS,
} from './object-store.js';
import { EMPTY_PAYLOAD_SHA256, type S3Credential, signS3Request } from './sigv4.js';

/** R2 and MinIO accept this name whatever region they run in. */
const DEFAULT_REGION = 'us-east-1';

/** `ACCESS_KEY_ID:SECRET_ACCESS_KEY`, and `:SESSION_TOKEN` for temporary AWS credentials. */
export function parseS3Credential(value: string): S3Credential {
  const [accessKeyId, secretAccessKey, sessionToken, ...rest] = value.split(':');
  if (!accessKeyId || !secretAccessKey || sessionToken === '' || rest.length)
    throw Object.assign(
      new Error(
        'The s3 sink credential must be ACCESS_KEY_ID:SECRET_ACCESS_KEY, with :SESSION_TOKEN for temporary credentials.',
      ),
      { code: 'EVIDENCE_CREDENTIAL_INVALID' },
    );
  return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
}

/**
 * The bucket's own address, ending in `/`. A custom endpoint takes the bucket in the path; so does
 * AWS for a dotted bucket name, which its certificate does not cover as a host.
 */
function bucketUrl(sink: EvidenceS3Sink): string {
  if (sink.endpoint) return `${sink.endpoint.replace(/\/+$/u, '')}/${sink.bucket}/`;
  const host = `s3.${sink.region ?? DEFAULT_REGION}.amazonaws.com`;
  return sink.bucket.includes('.')
    ? `https://${host}/${sink.bucket}/`
    : `https://${sink.bucket}.${host}/`;
}

/** The service's error name, such as `SignatureDoesNotMatch`; the rest of the body may name keys. */
async function errorName(response: Response): Promise<string | undefined> {
  return /<Code>([A-Za-z]{1,64})<\/Code>/u.exec(await response.text())?.[1];
}

export function s3Store(
  sink: EvidenceS3Sink,
  credential: S3Credential,
): { store: EvidenceObjectStore; readUrl(key: string): string } {
  const prefix = sink.prefix ?? '';
  const root = `${bucketUrl(sink)}${prefix}`;
  const request = (
    method: 'HEAD' | 'PUT',
    key: string,
    body?: { bytes: Uint8Array; contentType: string },
  ) => {
    assertObjectKey(key);
    const url = new URL(`${root}${key}`);
    return fetch(url, {
      method,
      headers: signS3Request({
        method,
        url,
        ...(body ? { headers: { 'content-type': body.contentType } } : {}),
        payloadSha256: body
          ? createHash('sha256').update(body.bytes).digest('hex')
          : EMPTY_PAYLOAD_SHA256,
        region: sink.region ?? DEFAULT_REGION,
        credential,
        now: new Date(),
      }),
      ...(body ? { body: Uint8Array.from(body.bytes) } : {}),
      // Not followed: S3 redirects a request signed for the wrong region, and evidence goes
      // only where the project says.
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  };
  return {
    store: {
      async has(key) {
        const response = await request('HEAD', key);
        if (response.ok) return true;
        if (response.status === 404) return false;
        return refuseResponse(
          'HEAD',
          key,
          response.status,
          response.status === 403
            ? 'Check the key, and that it may list the bucket: without that right S3 answers 403 for an object that is not there.'
            : undefined,
        );
      },
      async put(key, bytes, contentType) {
        const response = await request('PUT', key, { bytes, contentType });
        if (response.ok) await response.body?.cancel();
        else refuseResponse('PUT', key, response.status, await errorName(response));
      },
    },
    readUrl: sink.publicUrl
      ? (key) => `${sink.publicUrl!.replace(/\/+$/u, '')}/${prefix}${key}`
      : (key) => `${root}${key}`,
  };
}
