import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import type { DropArtifactContentType } from '@farmslot/protocol';

import { fetchDropMarkdown, isMarkdownDropArtifact } from './clipboard-model';

const artifact = (contentType: DropArtifactContentType) => ({
  artifact: { contentType, byteLength: 1, sha256: 'a'.repeat(64), path: '/api/drops/x/content' },
});

test('isMarkdownDropArtifact matches only text/markdown artifacts', () => {
  assert.equal(isMarkdownDropArtifact(artifact('text/markdown')), true);
  for (const type of ['text/html', 'image/svg+xml', 'image/png'] as const)
    assert.equal(isMarkdownDropArtifact(artifact(type)), false, type);
  assert.equal(isMarkdownDropArtifact({}), false);
});

test('fetchDropMarkdown reads text with auth headers, reports HTTP errors, and aborts', async (t) => {
  const seen: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers);
    if (req.url === '/ok') {
      res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
      res.end('# Title\n\n- é item\n');
    } else if (req.url === '/hang') {
      res.writeHead(200);
      res.write('# partial');
    } else if (req.url === '/down') {
      res.writeHead(503);
      res.end('down');
    } else {
      res.writeHead(404);
      res.end('missing');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { Authorization: 'Bearer drop-token' };

  assert.equal(
    await fetchDropMarkdown(`${base}/ok`, headers, new AbortController().signal),
    '# Title\n\n- é item\n',
  );
  assert.equal(seen[0].authorization, 'Bearer drop-token');

  await assert.rejects(
    fetchDropMarkdown(`${base}/gone`, headers, new AbortController().signal),
    /Artifact not captured yet/,
  );

  await assert.rejects(
    fetchDropMarkdown(`${base}/down`, headers, new AbortController().signal),
    /HTTP 503/,
  );

  const abort = new AbortController();
  const pending = fetchDropMarkdown(`${base}/hang`, headers, abort.signal);
  setImmediate(() => abort.abort());
  await assert.rejects(pending, { name: 'AbortError' });
});
