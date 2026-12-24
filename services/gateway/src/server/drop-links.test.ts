import assert from 'node:assert/strict';
import test from 'node:test';

import { withDropLinks } from './drop-links.js';

const framed = (html: string) =>
  withDropLinks(Buffer.from(html, 'utf8'))
    .toString('utf8')
    .replace(/<script>[\s\S]*?<\/script>/, '[links]');

test('the link script comes first, but never before the doctype or a byte order mark', () => {
  for (const [html, expected] of [
    ['<!doctype html><p>é</p>', '<!doctype html>[links]<p>é</p>'],
    ['\ufeff<!DOCTYPE html>\n<p>', '\ufeff<!DOCTYPE html>[links]\n<p>'],
    [
      ' <!-- <p> --><?xml version="1.0"?>\n<!doctype html><p>',
      ' <!-- <p> --><?xml version="1.0"?>\n<!doctype html>[links]<p>',
    ],
    ['<!--><!doctype html><p>', '<!--><!doctype html>[links]<p>'],
    ['<p>fragment</p>', '[links]<p>fragment</p>'],
    ['\ufeff<p>', '\ufeff[links]<p>'],
    ['<!-- never closed <!doctype html>', '[links]<!-- never closed <!doctype html>'],
    ['<!doctype', '[links]<!doctype'],
    ['', '[links]'],
  ])
    assert.equal(framed(html), expected, html);
});

test('many comments before the doctype stay cheap', () => {
  const html = `${'<!---->'.repeat(500_000)}<p>`;
  assert.ok(framed(html).startsWith('[links]<!---->'));
});
