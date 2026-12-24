import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DROP_LINKS_MESSAGE,
  dropLinksHostMessage,
  dropLinksUrl,
  parseDropLinksFrameMessage,
} from '../src/index.js';

const base = { type: DROP_LINKS_MESSAGE, v: 1 };

test('a drop frame may only report its load or one bounded link to open', () => {
  assert.deepEqual(parseDropLinksFrameMessage({ ...base, kind: 'ready' }), { kind: 'ready' });
  assert.deepEqual(parseDropLinksFrameMessage({ ...base, kind: 'loaded' }), { kind: 'loaded' });
  assert.deepEqual(parseDropLinksFrameMessage({ ...base, kind: 'open', href: '/drops/a' }), {
    kind: 'open',
    href: '/drops/a',
  });
  for (const refused of [
    null,
    'ready',
    [],
    { ...base },
    { ...base, kind: 'eval' },
    { ...base, kind: 'open' },
    { ...base, kind: 'open', href: '' },
    { ...base, kind: 'open', href: { toString: () => '/drops/a' } },
    { ...base, kind: 'open', href: `/drops/${'a'.repeat(5000)}` },
    { ...base, kind: 'open', href: '/drops/a', script: '1' },
    { ...base, kind: 'ready', href: '/drops/a' },
    { ...base, v: 2, kind: 'ready' },
    { ...base, type: 'other', kind: 'ready' },
    dropLinksHostMessage('http://gateway.test'),
  ])
    assert.equal(parseDropLinksFrameMessage(refused), undefined, JSON.stringify(refused));
});

test('the frame URL keeps the grant of the content URL', () => {
  assert.equal(dropLinksUrl('/api/drops/1/content'), '/api/drops/1/content?links=1');
  assert.equal(
    dropLinksUrl('/api/drops/1/content?_fs_drop=a.b'),
    '/api/drops/1/content?_fs_drop=a.b&links=1',
  );
});
