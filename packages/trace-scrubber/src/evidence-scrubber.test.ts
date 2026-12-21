import assert from 'node:assert/strict';
import test from 'node:test';

import { evidenceTextScrubber } from './evidence-scrubber.js';

const scrubber = evidenceTextScrubber({
  secretValues: ['sk-live-configured-value-1234'],
  usernames: ['farmops'],
  machines: ['macwork'],
});

test('a credential is named, so the builder refuses the bundle', () => {
  for (const value of [
    'used sk-live-configured-value-1234',
    'GITHUB_TOKEN=ghx_not_a_real_one_but_long',
    'sentry https://abc123@o1.ingest.sentry.io/42',
    `privateKey = 0x${'ab'.repeat(32)}`,
  ])
    assert.ok(scrubber.scrub(value).secret, value.slice(0, 12));
});

test('names, addresses and machines are replaced without refusing', () => {
  const { text, secret } = scrubber.scrub('farmops on macwork, mail someone@example.org');
  assert.equal(secret, undefined);
  assert.doesNotMatch(text, /farmops|macwork|someone@/u);
  // One text's counts never reach the next.
  assert.equal(scrubber.scrub('The count reads two notes.').text, 'The count reads two notes.');
});

test('the address of a configured gateway is refused under any scheme', () => {
  const withGateway = evidenceTextScrubber({ secretValues: [], usernames: [], machines: [] }, [
    'wss://farm.example.org/ws',
  ]);
  assert.equal(withGateway.scrub('Open https://farm.example.org/#runs').secret, 'gateway-url');
  assert.equal(withGateway.scrub('Open https://www.example.org/').secret, undefined);
});
