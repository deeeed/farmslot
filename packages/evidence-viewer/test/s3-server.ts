// A small S3-compatible service over real HTTP. It checks each signature from the raw request
// with its own arithmetic, not the client's, and answers errors in S3's XML.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import http, { type IncomingMessage } from 'node:http';

export interface S3ServerOptions {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region?: string;
  /** Serve GET to anyone, as a public bucket does. */
  publicRead?: boolean;
  /** A key without the right to list gets 403, not 404, for an object that is not there. */
  hideMissing?: boolean;
}

export interface S3Server {
  url: string;
  objects: Map<string, { type: string; bytes: Buffer }>;
  /** `METHOD /path` in arrival order. */
  requests: string[];
  close(): Promise<void>;
}

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const hmac = (key: string | Buffer, value: string) =>
  createHmac('sha256', key).update(value).digest();

/** The S3 error the request earns, or undefined when its signature and payload are right. */
function refusal(
  request: IncomingMessage,
  body: Buffer,
  options: S3ServerOptions,
): string | undefined {
  const { authorization = '', ...headers } = request.headers;
  const match =
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, ?SignedHeaders=([^,]+), ?Signature=([0-9a-f]{64})$/u.exec(
      authorization,
    );
  if (!match) return 'AccessDenied';
  const [, id, date, region, signed, signature] = match;
  if (id !== options.accessKeyId) return 'InvalidAccessKeyId';
  if (region !== (options.region ?? 'us-east-1')) return 'AuthorizationHeaderMalformed';
  const names = signed!.split(';');
  const required = Object.keys(headers).filter(
    (name) => name === 'host' || name === 'content-type' || name.startsWith('x-amz-'),
  );
  if (required.some((name) => !names.includes(name))) return 'AccessDenied';
  if (headers['x-amz-security-token'] !== options.sessionToken) return 'InvalidToken';
  const at = String(headers['x-amz-date']);
  const time = Date.parse(
    at.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/u, '$1-$2-$3T$4:$5:$6Z'),
  );
  if (!(Math.abs(Date.now() - time) < 15 * 60_000)) return 'RequestTimeTooSkewed';
  const payload = String(headers['x-amz-content-sha256']);
  if (payload !== sha256(body)) return 'XAmzContentSHA256Mismatch';
  let canonical = `${request.method}\n${request.url}\n\n`;
  for (const name of names) canonical += `${name}:${String(headers[name])}\n`;
  canonical += `\n${signed}\n${payload}`;
  const scope = `${date}/${region}/s3/aws4_request`;
  const dateKey = hmac(`AWS4${options.secretAccessKey}`, date!);
  const signingKey = hmac(hmac(hmac(dateKey, region!), 's3'), 'aws4_request');
  const expected = hmac(signingKey, `AWS4-HMAC-SHA256\n${at}\n${scope}\n${sha256(canonical)}`);
  return timingSafeEqual(expected, Buffer.from(signature!, 'hex'))
    ? undefined
    : 'SignatureDoesNotMatch';
}

export async function startS3Server(options: S3ServerOptions): Promise<S3Server> {
  const objects: S3Server['objects'] = new Map();
  const requests: string[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const method = request.method ?? '';
      const path = request.url ?? '/';
      requests.push(`${method} ${path}`);
      const body = Buffer.concat(chunks);
      const fail = (status: number, code: string) => {
        response.writeHead(status, { 'content-type': 'application/xml' });
        response.end(
          method === 'HEAD'
            ? undefined
            : `<?xml version="1.0"?><Error><Code>${code}</Code><AWSAccessKeyId>${options.accessKeyId}</AWSAccessKeyId></Error>`,
        );
      };
      const object = objects.get(path);
      if (method !== 'GET' || !options.publicRead) {
        const code = refusal(request, body, options);
        if (code) return fail(code === 'XAmzContentSHA256Mismatch' ? 400 : 403, code);
      }
      if (method === 'PUT') {
        objects.set(path, { type: String(request.headers['content-type']), bytes: body });
        response.writeHead(200).end();
        return;
      }
      if (!object) return options.hideMissing ? fail(403, 'AccessDenied') : fail(404, 'NoSuchKey');
      response.writeHead(200, {
        'content-type': object.type,
        'content-length': object.bytes.length,
      });
      response.end(method === 'HEAD' ? undefined : object.bytes);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The S3 server has no port.');
  return {
    url: `http://127.0.0.1:${address.port}`,
    objects,
    requests,
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}
