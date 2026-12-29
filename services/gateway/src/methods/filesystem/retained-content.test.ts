import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { createServer, get, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { gunzipSync } from 'node:zlib';

import { mimeForPath } from './range-serving.js';
import { holdsContent, serveRetainedContent } from './retained-content.js';

const body = Buffer.from(JSON.stringify({ rows: Array(400).fill('retained evidence') }));
const sha256 = createHash('sha256').update(body).digest('hex');
const tag = `"${sha256}"`;
const directory = await mkdtemp(path.join(tmpdir(), 'retained-content-'));
const file = path.join(directory, 'content');
await writeFile(file, body);
let opened = 0;

// /file/<name> streams a file, /buffer/<name> sends the same bytes from memory.
const server = createServer((req, res) => {
  res.setHeader('Vary', 'Origin');
  const [, source, name] = req.url!.split('/') as [string, string, string];
  const about = { name, mime: mimeForPath(name), sha256 };
  const openFile = () => {
    opened++;
    return open(file);
  };
  serveRetainedContent(
    req,
    res,
    source === 'buffer' ? { ...about, body } : { ...about, bytes: body.length, open: openFile },
  ).catch((error: Error) => res.destroy(error));
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
assert(address && typeof address === 'object');
const { port } = address;
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(directory, { recursive: true });
});

/** Without fetch, which would decompress the body and hide what was sent. */
async function read(url: string, headers: Record<string, string> = {}) {
  const res = await new Promise<IncomingMessage>((resolve, reject) =>
    get({ port, path: url, headers, agent: false }, resolve).on('error', reject),
  );
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(chunk as Buffer);
  return { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) };
}
const gzip = { 'accept-encoding': 'gzip, br' };

for (const source of ['file', 'buffer'])
  test(`${source}: text is compressed for a client that accepts it`, async () => {
    for (const name of ['report.json', 'report.md', 'worker.log']) {
      const sent = await read(`/${source}/${name}`, gzip);
      assert.equal(sent.status, 200);
      assert.equal(sent.headers['content-encoding'], 'gzip');
      assert.equal(sent.headers.etag, `W/${tag}`);
      assert.equal(sent.headers.vary, 'Origin, Accept-Encoding');
      assert.equal(sent.headers['content-length'], undefined);
      assert.ok(sent.body.length < body.length / 10, `${sent.body.length} of ${body.length}`);
      assert.deepEqual(gunzipSync(sent.body), body);
    }
    const plain = await read(`/${source}/report.json`);
    assert.deepEqual([plain.headers['content-encoding'], plain.headers.etag], [undefined, tag]);
    assert.equal(plain.headers['content-length'], String(body.length));
    assert.deepEqual(plain.body, body);
  });

test('media and byte ranges are sent as they are', async () => {
  const video = await read('/file/proof.mp4', gzip);
  assert.deepEqual([video.headers['content-encoding'], video.headers.etag], [undefined, tag]);
  const range = await read('/file/report.json', { ...gzip, range: 'bytes=0-9' });
  assert.deepEqual([range.status, range.headers['content-encoding']], [206, undefined]);
  assert.deepEqual(range.body, body.subarray(0, 10));
});

test('a client that holds the content gets 304 and the file is not opened', async () => {
  const before = opened;
  for (const held of [tag, `W/${tag}`, `"other", W/${tag}`, '*'])
    for (const url of ['/file/report.json', '/file/proof.mp4', '/buffer/report.json']) {
      const sent = await read(url, { ...gzip, 'if-none-match': held });
      assert.deepEqual([sent.status, sent.body.length], [304, 0], `${url} ${held}`);
      assert.match(sent.headers.etag!, new RegExp(sha256));
      assert.equal(sent.headers['cache-control'], 'no-cache');
    }
  assert.equal(opened, before);
  const changed = await read('/file/report.json', { 'if-none-match': '"other"' });
  assert.deepEqual([changed.status, changed.body.length], [200, body.length]);
  assert.equal(holdsContent('"other,*,value"', sha256), false, 'a star inside a tag');
  assert.equal(holdsContent(undefined, sha256), false);
  assert.equal(holdsContent(sha256, sha256), false, 'an unquoted value is not a tag');
});
