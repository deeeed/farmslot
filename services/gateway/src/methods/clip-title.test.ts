import assert from 'node:assert/strict';
import test from 'node:test';

import { DROP_LABEL_MAX_LENGTH, type DropArtifactContentType } from '@farmslot/protocol';

import { clearClipsForTests, dropPush } from './clip.js';
import { artifactTitle } from './clip-title.js';

const titleOf = (contentType: DropArtifactContentType, source: string) =>
  artifactTitle(contentType, Buffer.from(source));

test('HTML and SVG give the text of their title element, never markup to run', () => {
  const html = '<!doctype html><HEAD><Title lang="en">\n Q3 &amp; Q4 &lt;b&gt;\n plan </Title>';
  assert.equal(titleOf('text/html', html), 'Q3 & Q4 <b> plan');
  assert.equal(titleOf('image/svg+xml', '<svg><title>Flow</title></svg>'), 'Flow');
  for (const source of ['<h1>No title</h1>', '<title>never closed', '<title></title>', '<titles>x'])
    assert.equal(titleOf('text/html', source), undefined, source);
  assert.equal(titleOf('image/png', '<title>x</title>'), undefined);
});

test('Markdown gives its first level-one heading, past front matter and code', () => {
  const source =
    '---\n# yaml comment\n---\n## Sub\n```sh\n# shell comment\n```\n# The *real* `one`\n# Two';
  assert.equal(titleOf('text/markdown', source), 'The real one');
  assert.equal(titleOf('text/markdown', '#tag\ntext'), undefined);
});

test('a title is redacted, then cut, and hostile markup costs little', () => {
  const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123';
  const long = titleOf('text/html', `<title>GH_TOKEN=${secret} ${'x'.repeat(400)}</title>`);
  assert.equal(long, undefined);
  const bare = titleOf('text/html', `<title>${secret} ${'x'.repeat(400)}</title>`);
  assert.ok(bare && !bare.includes('abcdefghij') && bare.length <= DROP_LABEL_MAX_LENGTH);
  const url = 'https://me:CANARY@example.org/page?access_token=CANARY#CANARY';
  assert.equal(titleOf('text/html', `<title>See ${url} now</title>`), 'See example.org/page now');
  assert.equal(titleOf('text/markdown', `# See ${url} now`), 'See example.org/page now');
  for (const line of ['password: CANARY', 'API key = CANARY', '"token":"CANARY"'])
    assert.equal(titleOf('text/markdown', `# ${line}`), undefined, line);
  assert.equal(titleOf('text/markdown', '# Token rotation plan'), 'Token rotation plan');
  const query = 'https://example.org?email=alice@example.net&amp;sig=CANARY';
  assert.equal(titleOf('text/html', `<title>${query}</title>`), 'example.org');
  const started = performance.now();
  assert.equal(titleOf('text/html', '<title '.repeat(700_000)), undefined);
  for (const run of ['[', '](', 'a', '!['])
    assert.equal(titleOf('text/markdown', `# ${run.repeat(60_000)}`), undefined);
  assert.ok(performance.now() - started < 500);
});

test('a source with a Markdown link gives no title, whatever the file type', () => {
  for (const source of [
    '[Report](https://example.org/report)',
    '[Report]( //alice:CANARY@example.org/report )',
    '[Report]( <https://example.org/a b?CANARY> )',
    '[API](https://example.org/v1)/v2',
    '[Report](/reset( )#CANARY)',
    '[Report](/reset(\u00a0)#CANARY)',
    '[Report `](`](</reset))#CANARY>)',
    '[Report](</CANARY>)',
    '[Report](CANARY)',
  ]) {
    const markup = source.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    assert.equal(titleOf('text/markdown', `# ${source}`), undefined, source);
    assert.equal(titleOf('text/html', `<title>${markup}</title>`), undefined, source);
    assert.equal(titleOf('image/svg+xml', `<svg><title>${markup}</title></svg>`), undefined);
  }
  assert.equal(titleOf('text/markdown', '# [Draft] plan (v2)'), 'Draft plan (v2)');
});

test('a word that may carry a credential outside a full address gives no title', () => {
  for (const words of [
    'See //alice:CANARY@example.org/report',
    'See /\\/alice:CANARY@example.org/report',
    'See https://alice:CANARY',
    'See /reset#CANARY',
    'See /reset?CANARY',
    'See example.org/x?sig=CANARY',
    'See example.org?sig=CANARY',
    '/reset#CANARY,https://example.org',
    'https://example.org/https://alice:CANARY@example.net',
  ]) {
    assert.equal(titleOf('text/html', `<title>${words}</title>`), undefined, words);
    assert.equal(titleOf('text/markdown', `# ${words}`), undefined, words);
  }
  for (const plain of ['Fix #3191 for @alice', 'What next?', 'CI/CD and R&D // notes'])
    assert.equal(titleOf('text/markdown', `# ${plain}`), plain);
});

test('a pushed artifact keeps its file title only when nothing else names it', (t) => {
  t.after(clearClipsForTests);
  const principal = {
    id: 'farm',
    subject: { type: 'service' as const, displayName: 'farm' },
    roles: [],
  };
  const artifact = {
    contentBase64: Buffer.from('<title>From file</title>').toString('base64'),
    contentType: 'text/html',
  };
  assert.equal(dropPush(principal, { artifact }).drop.title, 'From file');
  assert.equal(dropPush(principal, { artifact, label: 'Named' }).drop.title, undefined);
  assert.equal(dropPush(principal, { artifact, slug: 'named' }).drop.title, undefined);
});
