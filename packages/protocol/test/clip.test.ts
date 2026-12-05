import assert from 'node:assert/strict';
import test from 'node:test';

import { resourceQuery } from '../src/client-cache/registry.js';
import { clipTextLinkParts, textLinkParts } from '../src/client-cache/text-links.js';
import {
  CLIP_ARTIFACT_MAX_BYTES,
  CLIP_GRANT_PARAM,
  CLIP_HISTORY_LIMIT,
  clipArtifactContentTypeForFileName,
  clipArtifactShortBadge,
  clipContentPath,
  clipLinkTarget,
  clipLinkUrl,
  clipViewerPath,
  DROP_ARTIFACT_MAX_BYTES,
  DROP_GRANT_PARAM,
  DROP_HISTORY_LIMIT,
  dropArtifactContentTypeForFileName,
  dropArtifactShortBadge,
  dropContentPath,
  dropLinkTarget,
  dropLinkUrl,
  dropTextLinkParts,
  dropViewerPath,
  isClipArtifactContentType,
  isClipSourceKind,
  isDropArtifactContentType,
  isDropSourceKind,
  isFarmslotDeepLinkUrl,
  isValidClipSlug,
  isValidClipTag,
  isValidDropSlug,
  isValidDropTag,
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

test('drop.list and legacy clip.list are live reads of the farm clipboard key', () => {
  const dropQuery = resourceQuery(Methods.DROP_LIST, {});
  assert.equal(dropQuery.live, true);
  assert.deepEqual(dropQuery.dependencies, [{ family: 'clipboard', scope: 'farm' }]);
  assert.throws(() => resourceQuery(Methods.DROP_LIST, { ownerId: 'bob' }));

  const clipQuery = resourceQuery(Methods.CLIP_LIST, {});
  assert.equal(clipQuery.live, true);
  assert.deepEqual(clipQuery.dependencies, [{ family: 'clipboard', scope: 'farm' }]);
  assert.throws(() => resourceQuery(Methods.CLIP_LIST, { ownerId: 'bob' }));

  assert.equal(Methods.DROP_PUSH, 'drop.push');
  assert.equal(Methods.DROP_LIST, 'drop.list');
  assert.equal(Methods.CLIP_PUSH, 'clip.push');
  assert.equal(Methods.CLIP_LIST, 'clip.list');
});

test('drop and legacy clip artifact helpers validate slugs, tags, source kinds, MIME types, badges, and paths', () => {
  assert.equal(DROP_HISTORY_LIMIT, 50);
  assert.equal(CLIP_HISTORY_LIMIT, DROP_HISTORY_LIMIT);
  assert.equal(DROP_ARTIFACT_MAX_BYTES, 5 * 1024 * 1024);
  assert.equal(CLIP_ARTIFACT_MAX_BYTES, DROP_ARTIFACT_MAX_BYTES);
  assert.equal(DROP_GRANT_PARAM, '_fs_drop');
  assert.equal(CLIP_GRANT_PARAM, '_fs_clip');
  assert.equal(isValidDropSlug, isValidClipSlug);
  assert.equal(isValidDropTag, isValidClipTag);
  assert.equal(isDropSourceKind, isClipSourceKind);
  assert.equal(isDropArtifactContentType, isClipArtifactContentType);
  assert.equal(dropArtifactContentTypeForFileName, clipArtifactContentTypeForFileName);
  assert.equal(dropArtifactShortBadge, clipArtifactShortBadge);
  assert.equal(dropLinkUrl, clipLinkUrl);
  assert.equal(dropLinkTarget, clipLinkTarget);
  assert.equal(dropTextLinkParts, clipTextLinkParts);

  assert.equal(isValidDropSlug('farm-board'), true);
  assert.equal(isValidDropSlug('a'), true);
  assert.equal(isValidDropSlug('a'.repeat(64)), true);
  assert.equal(isValidDropSlug('a'.repeat(65)), false);
  assert.equal(isValidDropSlug('Farm-Board'), false);
  assert.equal(isValidDropSlug('../etc/passwd'), false);
  assert.equal(isValidDropSlug('-leading'), false);

  assert.equal(isValidDropTag('qa'), true);
  assert.equal(isValidDropTag('v1.2_beta-1'), true);
  assert.equal(isValidDropTag('UPPER'), false);
  assert.equal(isValidDropTag('has space'), false);
  assert.equal(isValidDropTag('a'.repeat(33)), false);

  assert.equal(isDropSourceKind('tmux'), true);
  assert.equal(isDropSourceKind('copilot'), true);
  assert.equal(isDropSourceKind('worker'), true);
  assert.equal(isDropSourceKind('cli'), true);
  assert.equal(isDropSourceKind('unknown'), false);

  assert.equal(isDropArtifactContentType('text/html'), true);
  assert.equal(isDropArtifactContentType('image/svg+xml'), true);
  assert.equal(isDropArtifactContentType('text/markdown'), true);
  assert.equal(isDropArtifactContentType('image/png'), true);
  assert.equal(isDropArtifactContentType('image/jpeg'), true);
  assert.equal(isDropArtifactContentType('image/webp'), true);
  assert.equal(isDropArtifactContentType('application/javascript'), false);
  assert.equal(isDropArtifactContentType('application/pdf'), false);

  assert.equal(dropArtifactContentTypeForFileName('board.HTML'), 'text/html');
  assert.equal(dropArtifactContentTypeForFileName('page.htm'), 'text/html');
  assert.equal(dropArtifactContentTypeForFileName('diagram.svg'), 'image/svg+xml');
  assert.equal(dropArtifactContentTypeForFileName('notes.md'), 'text/markdown');
  assert.equal(dropArtifactContentTypeForFileName('shot.png'), 'image/png');
  assert.equal(dropArtifactContentTypeForFileName('photo.jpg'), 'image/jpeg');
  assert.equal(dropArtifactContentTypeForFileName('photo.jpeg'), 'image/jpeg');
  assert.equal(dropArtifactContentTypeForFileName('banner.webp'), 'image/webp');
  assert.equal(dropArtifactContentTypeForFileName('script.js'), undefined);
  assert.equal(dropArtifactContentTypeForFileName('README'), undefined);

  assert.equal(dropArtifactShortBadge('text/html'), 'HTML');
  assert.equal(dropArtifactShortBadge('image/svg+xml'), 'SVG');
  assert.equal(dropArtifactShortBadge('text/markdown'), 'MD');
  assert.equal(dropArtifactShortBadge('image/png'), 'IMG');

  assert.equal(dropViewerPath({ id: 'abc', slug: 'farm-board' }), '/drops/farm-board');
  assert.equal(dropViewerPath({ id: 'abc' }), '/drops/abc');
  assert.equal(clipViewerPath({ id: 'abc', slug: 'farm-board' }), '/drops/farm-board');
  assert.equal(
    dropContentPath({
      id: 'abc',
      artifact: {
        contentType: 'text/html',
        byteLength: 10,
        sha256: '0'.repeat(64),
        path: '/api/drops/abc/content',
      },
    }),
    '/api/drops/abc/content',
  );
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
  assert.equal(dropContentPath({ id: 'abc' }), '/api/drops/abc/content');
  assert.equal(clipContentPath({ id: 'abc' }), '/api/drops/abc/content');
});
