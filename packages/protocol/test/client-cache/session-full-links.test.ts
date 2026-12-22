import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  readFullWorkLinks,
  truncatedWorkLinksKey,
} from '../../src/client-cache/session-full-links.js';
import { emptyNativeSessionWorkLinks } from '../../src/rpc/native-session-links.js';

const workLinks = { ...emptyNativeSessionWorkLinks(), runIds: ['run-9'] };
const ref = { id: 's1', executionNodeId: 'macwork' };
const totals = { prs: 0, tickets: 0, runIds: 9, dropIds: 0 };

test('only a truncated row has a key, and it changes when a link is added or removed', () => {
  assert.equal(truncatedWorkLinksKey(undefined), undefined);
  assert.equal(truncatedWorkLinksKey({ ...ref, workLinks }), undefined);
  const key = truncatedWorkLinksKey({ ...ref, workLinks, workLinkTotals: totals });
  assert.ok(key);
  assert.equal(truncatedWorkLinksKey({ ...ref, workLinks, workLinkTotals: { ...totals } }), key);
  assert.notEqual(
    truncatedWorkLinksKey({ ...ref, workLinks, workLinkTotals: { ...totals, runIds: 8 } }),
    key,
  );
});

test('the full links come from a one-event read of that session', async () => {
  const calls: unknown[] = [];
  const client = {
    async request<T>(method: string, params?: unknown): Promise<T> {
      calls.push([method, params]);
      const reply: unknown = { session: { ...ref, workLinks } };
      return reply as T;
    },
  };
  assert.deepEqual(await readFullWorkLinks(client, ref), workLinks);
  assert.deepEqual(calls, [
    ['native.session.read', { sessionId: 's1', executionNodeId: 'macwork', limit: 1 }],
  ]);
});
