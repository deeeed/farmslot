import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';

import type { DropArtifactContentType, DropItem } from '@farmslot/protocol';

import {
  currentDropRevision,
  DROP_REVISION_CHANGED_MESSAGE,
  fetchDropMarkdown,
  isMarkdownDropArtifact,
} from './clipboard-model';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

const artifact = (contentType: DropArtifactContentType) => ({
  artifact: { contentType, byteLength: 1, sha256: 'a'.repeat(64), path: '/api/drops/x/content' },
});

function markdownDrop(body: string, label: string): DropItem {
  return {
    id: 'md-1',
    kind: 'artifact',
    label,
    text: label,
    principalId: 'bot',
    slug: 'notes',
    artifact: {
      contentType: 'text/markdown',
      fileName: 'notes.md',
      byteLength: Buffer.byteLength(body),
      sha256: sha(body),
      path: '/api/drops/md-1/content',
    },
    createdAt: '2026-12-18T00:00:00.000Z',
  };
}

/** A loopback gateway whose `/api/drops/md-1/content` serves whatever `body.current` holds. */
async function serveDrops(t: TestContext, body: { current: string }) {
  const seen: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers);
    if (req.url === '/api/drops/md-1/content') {
      res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
      res.end(body.current);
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
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

test('isMarkdownDropArtifact matches only text/markdown artifacts', () => {
  assert.equal(isMarkdownDropArtifact(artifact('text/markdown')), true);
  for (const type of ['text/html', 'image/svg+xml', 'image/png'] as const)
    assert.equal(isMarkdownDropArtifact(artifact(type)), false, type);
  assert.equal(isMarkdownDropArtifact({}), false);
});

test('fetchDropMarkdown reads text with auth headers, reports HTTP errors, and aborts', async (t) => {
  const v1 = '# Title\n\n- é item\n';
  const { base, seen } = await serveDrops(t, { current: v1 });
  const headers = { Authorization: 'Bearer drop-token' };
  const url = `${base}/api/drops/md-1/content`;
  const signal = () => new AbortController().signal;

  assert.equal(await fetchDropMarkdown(url, sha(v1), headers, signal()), v1);
  assert.equal(seen[0].authorization, 'Bearer drop-token');
  await assert.rejects(
    fetchDropMarkdown(`${base}/gone`, sha(v1), headers, signal()),
    /Artifact not captured yet/,
  );
  await assert.rejects(fetchDropMarkdown(`${base}/down`, sha(v1), headers, signal()), /HTTP 503/);

  const abort = new AbortController();
  const pending = fetchDropMarkdown(`${base}/hang`, sha(v1), headers, abort.signal);
  setImmediate(() => abort.abort());
  await assert.rejects(pending, { name: 'AbortError' });
});

test('a --slug republish while Companion holds the earlier list item never shows the new body under the old revision', async (t) => {
  const v1 = '# Notes v1\n';
  const v2 = '# Notes v2\n\nRepublished.\n';
  const body = { current: v1 };
  const { base } = await serveDrops(t, body);
  const url = `${base}/api/drops/md-1/content`;
  const held = markdownDrop(v1, 'Notes v1');
  const signal = () => new AbortController().signal;

  assert.equal(await fetchDropMarkdown(url, held.artifact!.sha256, {}, signal()), v1);

  // `farmslot drop --slug notes` again: same id and content URL, new bytes.
  body.current = v2;
  await assert.rejects(
    fetchDropMarkdown(url, held.artifact!.sha256, {}, signal()),
    new RegExp(DROP_REVISION_CHANGED_MESSAGE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
  );

  // The live list now carries the new revision; the held item resolves to it and reads v2.
  const republished = markdownDrop(v2, 'Notes v2');
  assert.equal(currentDropRevision([republished], held), republished);
  assert.equal(currentDropRevision([], held), held, 'a drop missing from the list stays as held');
  const shown = currentDropRevision([republished], held);
  assert.equal(await fetchDropMarkdown(url, shown.artifact!.sha256, {}, signal()), v2);
  assert.equal(shown.label, 'Notes v2');
});
