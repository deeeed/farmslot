// AWS Signature Version 4 for one S3 object request, signed in the Authorization header.
// https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
import { createHash, createHmac } from 'node:crypto';

export interface S3Credential {
  accessKeyId: string;
  secretAccessKey: string;
  /** Temporary (STS) credentials only. */
  sessionToken?: string;
}

export interface S3SignRequest {
  method: string;
  /** Without a query: no request here has one. */
  url: URL;
  /** Every header the signature must cover, beyond `host` and the `x-amz-*` ones added here. */
  headers?: Readonly<Record<string, string>>;
  /** Hex sha256 of the body, which the service checks against what arrives. */
  payloadSha256: string;
  region: string;
  credential: S3Credential;
  now: Date;
}

const ALGORITHM = 'AWS4-HMAC-SHA256';
export const EMPTY_PAYLOAD_SHA256 = createHash('sha256').digest('hex');

const hmac = (key: string | Buffer, value: string) =>
  createHmac('sha256', key).update(value, 'utf8').digest();

/** S3 encodes each path segment once, leaving only unreserved characters. */
const canonicalPath = (url: URL) =>
  url.pathname
    .split('/')
    .map((segment) =>
      encodeURIComponent(decodeURIComponent(segment)).replace(
        /[!'()*]/gu,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join('/');

/** The exact text S3 hashes, and the header names it covers. */
export function canonicalS3Request(
  method: string,
  url: URL,
  headers: Readonly<Record<string, string>>,
  payloadSha256: string,
): { text: string; signedHeaders: string } {
  const entries = Object.entries({ ...headers, host: url.host })
    .map(([name, value]) => [name.toLowerCase(), value.trim().replace(/ +/gu, ' ')] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const signedHeaders = entries.map(([name]) => name).join(';');
  const lines = entries.map(([name, value]) => `${name}:${value}\n`).join('');
  return {
    text: [method, canonicalPath(url), '', lines, signedHeaders, payloadSha256].join('\n'),
    signedHeaders,
  };
}

/** The headers to send, `authorization` included. `host` is signed but left to the HTTP client. */
export function signS3Request(request: S3SignRequest): Record<string, string> {
  const { method, url, payloadSha256, region, credential } = request;
  const timestamp = request.now.toISOString().replace(/[-:]|\.\d{3}/gu, '');
  const date = timestamp.slice(0, 8);
  const headers: Record<string, string> = {
    ...request.headers,
    'x-amz-content-sha256': payloadSha256,
    'x-amz-date': timestamp,
    ...(credential.sessionToken ? { 'x-amz-security-token': credential.sessionToken } : {}),
  };
  const canonical = canonicalS3Request(method, url, headers, payloadSha256);
  const scope = `${date}/${region}/s3/aws4_request`;
  const digest = createHash('sha256').update(canonical.text, 'utf8').digest('hex');
  const key = [date, region, 's3', 'aws4_request'].reduce<string | Buffer>(
    hmac,
    `AWS4${credential.secretAccessKey}`,
  );
  const signature = hmac(key, [ALGORITHM, timestamp, scope, digest].join('\n')).toString('hex');
  return {
    ...headers,
    authorization: `${ALGORITHM} Credential=${credential.accessKeyId}/${scope},SignedHeaders=${canonical.signedHeaders},Signature=${signature}`,
  };
}
