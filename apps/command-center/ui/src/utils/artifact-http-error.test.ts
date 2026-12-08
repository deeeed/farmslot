import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readArtifactErrorMessage } from './artifact-http-error.js';

test('readArtifactErrorMessage returns the gateway plain-text explanation on non-OK responses', async () => {
  const response = new Response(
    'This artifact is not synced to the gateway yet (run is still active).',
    { status: 404, headers: { 'Content-Type': 'text/plain' } },
  );
  assert.equal(
    await readArtifactErrorMessage(response),
    'This artifact is not synced to the gateway yet (run is still active).',
  );
});

test('readArtifactErrorMessage falls back to HTTP status on empty bodies and HTML error pages', async () => {
  assert.equal(await readArtifactErrorMessage(new Response('', { status: 404 })), 'HTTP 404');
  assert.equal(
    await readArtifactErrorMessage(new Response('   \n\t ', { status: 502 })),
    'HTTP 502',
  );
  assert.equal(
    await readArtifactErrorMessage(
      new Response('<html><body><h1>502 Bad Gateway</h1></body></html>', {
        status: 502,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }),
    ),
    'HTTP 502',
  );
  assert.equal(
    await readArtifactErrorMessage(
      new Response('<!DOCTYPE html><html><body>Not Found</body></html>', {
        status: 404,
      }),
    ),
    'HTTP 404',
  );
});

test('readArtifactErrorMessage bounds oversized plain-text error bodies', async () => {
  const longText = 'x'.repeat(10_000);
  const message = await readArtifactErrorMessage(
    new Response(longText, { status: 500, headers: { 'Content-Type': 'text/plain' } }),
  );
  assert.equal(message.length, 280);
  assert.ok(message.endsWith('…'));
});
