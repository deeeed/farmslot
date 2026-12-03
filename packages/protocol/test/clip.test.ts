import assert from 'node:assert/strict';
import test from 'node:test';

import { resourceQuery } from '../src/client-cache/registry.js';
import { clipTextLinkParts, textLinkParts } from '../src/client-cache/text-links.js';
import { clipLinkTarget, clipLinkUrl, isFarmslotDeepLinkUrl } from '../src/rpc/clip.js';
import { Methods } from '../src/rpc/registry.js';

test('a link clip is exactly one http(s) or Farmslot deep-link address, balanced brackets included', () => {
  assert.equal(
    clipLinkUrl(' https://en.wikipedia.org/wiki/Clipboard_(computing) ')?.pathname,
    '/wiki/Clipboard_(computing)',
  );
  assert.equal(clipLinkUrl(' https://claude.ai/code/artifact/1 ')?.host, 'claude.ai');
  assert.equal(clipLinkUrl('http://example.com/a?b=1#c')?.host, 'example.com');
  assert.equal(
    clipLinkUrl(' farmslot-dev://view/#slot/macpro-audiolab-1?runId=r1 ')?.hash,
    '#slot/macpro-audiolab-1?runId=r1',
  );
  assert.equal(clipLinkUrl('farmslot://view/#run/run-1')?.protocol, 'farmslot:');
  assert.equal(
    clipLinkUrl('farmslot-preview://copilot?draft=check')?.protocol,
    'farmslot-preview:',
  );
  assert.equal(clipLinkUrl('farmslot-development:///native?sessionId=s1')?.pathname, '/native');
  assert.equal(clipLinkUrl('farmslot://pair?payload=%7B%7D')?.hostname, 'pair');
  // Explicit deep links keep encodeURIComponent trailing punctuation such as `!` or `.`.
  assert.equal(
    clipLinkUrl('farmslot://copilot?draft=Fix%20now!')?.searchParams.get('draft'),
    'Fix now!',
  );
  assert.equal(
    clipLinkUrl('farmslot://copilot?draft=Check%20run-1.')?.searchParams.get('draft'),
    'Check run-1.',
  );

  assert.equal(clipLinkUrl('https://a.test b'), undefined);
  assert.equal(clipLinkUrl('see https://a.test'), undefined);
  // Trailing punctuation is not part of an http(s) address, so this is not one link.
  assert.equal(clipLinkUrl('https://a.test.'), undefined);
  for (const rejected of [
    'javascript:alert(1)',
    'file:///etc/hosts',
    'data:text/html,<b>x</b>',
    'mailto:ops@example.com',
    'tel:+15551234',
    'intent://scan/#Intent;end',
    'ftp://example.com/a',
    'farmslot://',
    'farmslot:///',
    'farmslot://user:pass@run/1',
    'farmslot://run:8080/1',
    'farmslot-evil://run/1',
    'not-farmslot://run/1',
    'https://a.test:99999',
  ]) {
    assert.equal(clipLinkUrl(rejected), undefined, rejected);
    assert.equal(clipLinkTarget(rejected), undefined, rejected);
  }
});

test('clipLinkTarget classifies http(s) web links vs allowlisted Farmslot deep links', () => {
  const web = clipLinkTarget('https://play.google.com/store/apps');
  assert.equal(web?.kind, 'web');
  assert.equal(web?.url.host, 'play.google.com');
  assert.equal(isFarmslotDeepLinkUrl(web!.url), false);

  for (const href of [
    'farmslot://view/#run/r1',
    'farmslot-dev://view/#slot/macpro-audiolab-1?runId=r1',
    'farmslot-development:///run/r1',
    'farmslot-preview://copilot?draft=hi',
  ]) {
    const deep = clipLinkTarget(href);
    assert.equal(deep?.kind, 'deeplink', href);
    assert.equal(isFarmslotDeepLinkUrl(deep!.url), true, href);
  }
});

test('links inside clip text keep balanced brackets, drop sentence punctuation, and link Farmslot deep links', () => {
  assert.deepEqual(textLinkParts('See https://en.wikipedia.org/wiki/Clipboard_(computing).'), [
    { text: 'See ' },
    {
      text: 'https://en.wikipedia.org/wiki/Clipboard_(computing)',
      href: 'https://en.wikipedia.org/wiki/Clipboard_(computing)',
    },
    { text: '.' },
  ]);
  assert.deepEqual(
    clipTextLinkParts(
      'Open farmslot-dev://view/#slot/macpro-audiolab-1?runId=r1, or https://example.com/a.',
    ),
    [
      { text: 'Open ' },
      {
        text: 'farmslot-dev://view/#slot/macpro-audiolab-1?runId=r1',
        href: 'farmslot-dev://view/#slot/macpro-audiolab-1?runId=r1',
      },
      { text: ', or ' },
      { text: 'https://example.com/a', href: 'https://example.com/a' },
      { text: '.' },
    ],
  );
});

test('clip.list is a live read of the farm clipboard key', () => {
  const query = resourceQuery(Methods.CLIP_LIST, {});
  assert.equal(query.live, true);
  assert.deepEqual(query.dependencies, [{ family: 'clipboard', scope: 'farm' }]);
  assert.throws(() => resourceQuery(Methods.CLIP_LIST, { ownerId: 'bob' }));
});
