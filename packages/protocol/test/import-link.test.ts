import assert from 'node:assert/strict';
import test from 'node:test';

import { importRouteFromLink, packUrlFromInput } from '../src/surfaces/import-link.js';
import { validViewRoute } from '../src/surfaces/view-links.js';

const link = (query: string) => importRouteFromLink(`farmslot://import?${query}`);

test('an import link opens the prefilled form', () => {
  const pack = 'https://git.example.com/acme/farm.git';
  const route = link(`pack=${encodeURIComponent(pack)}&ref=release%2F1`);
  assert.equal(route, `#import?${new URLSearchParams({ pack, ref: 'release/1' })}`);
  assert.ok(validViewRoute(route));
  assert.equal(
    link('pack=git@github.com:acme/farm.git'),
    '#import?pack=git%40github.com%3Aacme%2Ffarm.git',
  );
  assert.ok(link('ref=main&pack=https://github.com/acme/farm'));
});

test('an import link carries one public repository URL and nothing else', () => {
  for (const query of [
    '',
    'ref=main',
    'pack=',
    'pack=acme/farm',
    'pack=/etc/passwd',
    'pack=file:///tmp/farm',
    'pack=http://github.com/acme/farm',
    'pack=https://user:token@github.com/acme/farm',
    'pack=https://github.com/acme/farm%3Ftoken%3Dx',
    'pack=https://github.com/acme/farm&pack=https://github.com/other/farm',
    'pack=https://github.com/acme/farm&acceptScripts=true',
    'pack=https://github.com/acme/farm&ref=--upload-pack%3Dx',
    'pack=https://github.com/acme/farm&ref=',
    'pack=https://github.com/acme/farm&ref=a&ref=b',
    'pack=https://github.com/acme/farm#approve',
  ])
    assert.equal(link(query), null, query);
  assert.equal(importRouteFromLink('farmslot://import/plan?pack=https://github.com/a/b'), null);
  assert.equal(importRouteFromLink('https://import?pack=https://github.com/a/b'), null);
});

test('typed input accepts the GitHub shorthand', () => {
  assert.equal(packUrlFromInput(' acme/farm '), 'https://github.com/acme/farm');
  assert.equal(packUrlFromInput('https://user:token@github.com/acme/farm'), undefined);
  assert.equal(packUrlFromInput('../farm'), undefined);
});
