import assert from 'node:assert/strict';
import test from 'node:test';

import { resourceQuery } from '../src/client-cache/registry.js';
import { clipTextLinkParts, textLinkParts } from '../src/client-cache/text-links.js';
import {
  CLIP_ARTIFACT_MAX_BYTES,
  CLIP_HISTORY_LIMIT,
  clipArtifactContentTypeForFileName,
  clipArtifactShortBadge,
  clipContentPath,
  clipLinkTarget,
  clipLinkUrl,
  clipViewerPath,
  isClipArtifactContentType,
  isClipSourceKind,
  isFarmslotDeepLinkUrl,
  isValidClipSlug,
  isValidClipTag,
} from '../src/rpc/clip.js';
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

test('clip artifact helpers validate slugs, tags, source kinds, MIME types, badges, and paths', () => {
  assert.equal(CLIP_HISTORY_LIMIT, 50);
  assert.equal(CLIP_ARTIFACT_MAX_BYTES, 5 * 1024 * 1024);

  assert.equal(isValidClipSlug('farm-board'), true);
  assert.equal(isValidClipSlug('a'), true);
  assert.equal(isValidClipSlug('a'.repeat(64)), true);
  assert.equal(isValidClipSlug('a'.repeat(65)), false);
  assert.equal(isValidClipSlug('Farm-Board'), false);
  assert.equal(isValidClipSlug('../etc/passwd'), false);
  assert.equal(isValidClipSlug('-leading'), false);

  assert.equal(isValidClipTag('qa'), true);
  assert.equal(isValidClipTag('v1.2_beta-1'), true);
  assert.equal(isValidClipTag('UPPER'), false);
  assert.equal(isValidClipTag('has space'), false);
  assert.equal(isValidClipTag('a'.repeat(33)), false);

  assert.equal(isClipSourceKind('tmux'), true);
  assert.equal(isClipSourceKind('copilot'), true);
  assert.equal(isClipSourceKind('worker'), true);
  assert.equal(isClipSourceKind('cli'), true);
  assert.equal(isClipSourceKind('unknown'), false);

  assert.equal(isClipArtifactContentType('text/html'), true);
  assert.equal(isClipArtifactContentType('image/svg+xml'), true);
  assert.equal(isClipArtifactContentType('text/markdown'), true);
  assert.equal(isClipArtifactContentType('image/png'), true);
  assert.equal(isClipArtifactContentType('image/jpeg'), true);
  assert.equal(isClipArtifactContentType('image/webp'), true);
  assert.equal(isClipArtifactContentType('application/javascript'), false);
  assert.equal(isClipArtifactContentType('application/pdf'), false);

  assert.equal(clipArtifactContentTypeForFileName('board.HTML'), 'text/html');
  assert.equal(clipArtifactContentTypeForFileName('page.htm'), 'text/html');
  assert.equal(clipArtifactContentTypeForFileName('diagram.svg'), 'image/svg+xml');
  assert.equal(clipArtifactContentTypeForFileName('notes.md'), 'text/markdown');
  assert.equal(clipArtifactContentTypeForFileName('shot.png'), 'image/png');
  assert.equal(clipArtifactContentTypeForFileName('photo.jpg'), 'image/jpeg');
  assert.equal(clipArtifactContentTypeForFileName('photo.jpeg'), 'image/jpeg');
  assert.equal(clipArtifactContentTypeForFileName('banner.webp'), 'image/webp');
  assert.equal(clipArtifactContentTypeForFileName('script.js'), undefined);
  assert.equal(clipArtifactContentTypeForFileName('README'), undefined);

  assert.equal(clipArtifactShortBadge('text/html'), 'HTML');
  assert.equal(clipArtifactShortBadge('image/svg+xml'), 'SVG');
  assert.equal(clipArtifactShortBadge('text/markdown'), 'MD');
  assert.equal(clipArtifactShortBadge('image/png'), 'IMG');

  assert.equal(clipViewerPath({ id: 'abc', slug: 'farm-board' }), '/clips/farm-board');
  assert.equal(clipViewerPath({ id: 'abc' }), '/clips/abc');
  assert.equal(
    clipContentPath({
      id: 'abc',
      artifact: {
        contentType: 'text/html',
        byteLength: 10,
        sha256: '0'.repeat(64),
        path: '/api/clips/abc/content',
      },
    }),
    '/api/clips/abc/content',
  );
  assert.equal(clipContentPath({ id: 'abc' }), '/api/clips/abc/content');
});
