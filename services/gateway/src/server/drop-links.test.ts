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
    ['<!-- a --!><!doctype html><p>', '<!-- a --!><!doctype html>[links]<p>'],
    [
      `${'<!-- a -->\n'.repeat(300)}<!doctype html>`,
      `${'<!-- a -->\n'.repeat(300)}<!doctype html>[links]`,
    ],
    ['<p>fragment</p>', '[links]<p>fragment</p>'],
    ['\ufeff<p>', '\ufeff[links]<p>'],
    ['<!-- never closed <!doctype html>', '[links]<!-- never closed <!doctype html>'],
    ['<!doctype', '[links]<!doctype'],
    ['', '[links]'],
  ])
    assert.equal(framed(html), expected, html);
});

test('a 5 MiB page built to slow the doctype search does not', () => {
  const size = 5 * 1024 * 1024;
  for (const [start, part] of [
    ['', '<!---->'],
    ['', '<!---->\n'],
    ['', '<?>'],
    ['', ' '],
    ['', '<!--'],
    ['<!--', '-'],
    ['', '<?'],
    ['', '<!doctype '],
  ]) {
    const html = Buffer.from(start + part.repeat(Math.floor(size / part.length)));
    const started = performance.now();
    withDropLinks(html);
    const ms = performance.now() - started;
    assert.ok(ms < 250, `${part}: ${ms} ms`);
  }
});
