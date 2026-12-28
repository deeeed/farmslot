import assert from 'node:assert/strict';
import test from 'node:test';

import {
  detectRawLanguage,
  prettifyRawContent,
  RAW_HIGHLIGHT_MAX_CHARS,
  RAW_PRETTIFY_MAX_CHARS,
} from './raw-content-format.js';

const sniff = (content: string) => detectRawLanguage({ content });

test('a known extension names the language, before MIME type and content', () => {
  for (const [fileName, language] of [
    ['notes.md', 'markdown'],
    ['a/b/Data.JSON', 'json'],
    ['events.ndjson', 'jsonl'],
    ['page.htm', 'html'],
    ['icon.svg', 'xml'],
    ['ci.yml', 'yaml'],
    ['Cargo.toml', 'toml'],
    ['site.css', 'css'],
    ['run.mjs', 'javascript'],
    ['view.ts', 'typescript'],
    ['setup.sh', 'bash'],
    ['main.py', 'python'],
    ['q.sql', 'sql'],
    ['fix.patch', 'diff'],
  ])
    assert.equal(
      detectRawLanguage({ content: '{"a":1}', fileName, mimeType: 'text/css' }),
      language,
      fileName,
    );
  // Neither an unknown extension nor an Object member name decides.
  for (const fileName of ['trace.log', 'x.constructor'])
    assert.equal(detectRawLanguage({ content: '{"a":1}', fileName }), 'json');
});

test('a MIME type names the language, and text/plain leaves it to the content', () => {
  for (const [mimeType, language] of [
    ['application/json; charset=utf-8', 'json'],
    ['application/ld+json', 'json'],
    ['application/x-ndjson', 'jsonl'],
    ['text/markdown', 'markdown'],
    ['text/html', 'html'],
    ['image/svg+xml', 'xml'],
    ['application/x-yaml', 'yaml'],
    ['application/x-sh', 'bash'],
    ['text/x-diff', 'diff'],
  ])
    assert.equal(detectRawLanguage({ content: 'x', mimeType }), language, mimeType);
  assert.equal(detectRawLanguage({ content: '[1]', mimeType: 'text/plain' }), 'json');
});

test('content alone is enough for common formats', () => {
  for (const [language, content] of [
    ['json', '\n{"a": [1]}'],
    ['jsonl', '{"a":1}\n\n{"a":2}\n'],
    ['html', '<!-- one --><!-- two -->\n<!DOCTYPE html><p>x</p>'],
    ['html', '<div class="a">x</div>'],
    ['xml', '<?xml version="1.0"?><a/>'],
    ['xml', '<feed xmlns="x"><entry/></feed>'],
    ['yaml', '# deploy\nname: ci\non:\n  push:\n    - main\n'],
    ['toml', '# lib\n[package]\nname = "x"\n'],
    ['css', '/* a */ .card > a { color: red; }'],
    ['javascript', "import x from 'y';\nconst a = 1;"],
    ['typescript', 'export interface A {\n  x: string;\n}'],
    ['typescript', 'function f(a: string): void {\n}'],
    ['bash', '#!/usr/bin/env bash\nset -e'],
    ['python', '#!/usr/bin/env python3\nprint(1)'],
    ['python', 'import os\n\ndef main(a):\n    pass\n'],
    ['sql', '-- all\nSELECT id\nFROM runs;'],
    ['diff', 'diff --git a/x b/x\n'],
    ['diff', '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n'],
    ['markdown', '# Title\n\n- one\n- two\n'],
    ['markdown', 'Run:\n\n```sh\nls\n```\n'],
  ])
    assert.equal(sniff(content!), language, content);
});

test('prose and logs stay plain', () => {
  for (const content of [
    '',
    'Plain proof text',
    'Select the row from the list; then update it.',
    '# just a comment',
    '[2026-12-28 10:00:01] INFO started\n[2026-12-28 10:00:02] ERROR a < b\n',
    '5',
    '{not json}',
  ])
    assert.equal(sniff(content), 'text', content);
});

test('hostile text is sniffed in bounded time', () => {
  const started = performance.now();
  sniff('<!--a-->'.repeat(900) + '&');
  sniff('/*a*/'.repeat(1500) + '&');
  sniff(`<a${' b'.repeat(4000)}`);
  sniff(`):${' '.repeat(8000)}`);
  assert.ok(performance.now() - started < 1000);
});

test('JSON is laid out as JSON.stringify does', () => {
  const value = { a: [1, { b: null }], empty: {}, none: [], text: 'x: {"y"}, [\\"]', t: true };
  assert.equal(prettifyRawContent(JSON.stringify(value), 'json'), JSON.stringify(value, null, 2));
});

test('JSON keeps what a reparse would change: big numbers, escapes, key order and repeats', () => {
  assert.equal(
    prettifyRawContent('{"id":12345678901234567890,"2":1.0,"1":"\\u003cb\\u003e","2":2}', 'json'),
    '{\n  "id": 12345678901234567890,\n  "2": 1.0,\n  "1": "\\u003cb\\u003e",\n  "2": 2\n}',
  );
});

test('JSON Lines lays out each record, and one bad line refuses them all', () => {
  assert.equal(
    prettifyRawContent('{"a":1}\r\n\r\n[2]\r\n', 'jsonl'),
    '{\n  "a": 1\n}\n[\n  2\n]\n',
  );
  assert.equal(prettifyRawContent('{"a":1}\n{"a":\n', 'jsonl'), undefined);
});

test('Prettify is offered only when it changes the text', () => {
  const pretty = JSON.stringify({ a: [1] }, null, 2);
  for (const content of [pretty, `${pretty}\n`, pretty.replaceAll('\n', '\r\n'), '5', '{bad', ''])
    assert.equal(prettifyRawContent(content, 'json'), undefined, content);
  assert.equal(prettifyRawContent('# a\n', 'markdown'), undefined);
  for (const [content, language] of [
    ['{"a":[1,{}]}\n', 'json'],
    ['<a><b>x</b><c/></a>\n', 'xml'],
  ] as const) {
    const once = prettifyRawContent(content, language)!;
    assert.ok(once.endsWith('\n'));
    assert.equal(prettifyRawContent(once, language), undefined, 'already laid out');
  }
});

test('XML indents elements and copies text, comments, CDATA and preserved space as written', () => {
  const source =
    '<?xml version="1.0"?><!DOCTYPE r [<!ENTITY e "x>y">]><r a="1>0"><!-- a\n  <b> --><i><n>1</n><e/></i><m>one <b>two</b> </m><c><![CDATA[ </c> ]]></c><s xml:space="preserve"> <k/> </s><w> </w></r>';
  assert.equal(
    prettifyRawContent(source, 'xml'),
    [
      '<?xml version="1.0"?>',
      '<!DOCTYPE r [<!ENTITY e "x>y">]>',
      '<r a="1>0">',
      '  <!-- a\n  <b> -->',
      '  <i>',
      '    <n>1</n>',
      '    <e/>',
      '  </i>',
      '  <m>one <b>two</b> </m>',
      '  <c><![CDATA[ </c> ]]></c>',
      '  <s xml:space="preserve"> <k/> </s>',
      '  <w> </w>',
      '</r>',
    ].join('\n'),
  );
});

test('HTML knows void elements and leaves script, style, textarea and pre alone', () => {
  assert.equal(
    prettifyRawContent(
      '<!doctype html><HTML><head><meta charset=utf-8><style>a{b:c}</style></head><body><img src=x onerror=alert(1)><script>if (a</b>/.exec(c)) {\n x("</div>") }</script><pre> <b>1</b>\n  2</pre></body></html>',
      'html',
    ),
    [
      '<!doctype html>',
      '<HTML>',
      '  <head>',
      '    <meta charset=utf-8>',
      '    <style>a{b:c}</style>',
      '  </head>',
      '  <body>',
      '    <img src=x onerror=alert(1)>',
      '    <script>if (a</b>/.exec(c)) {\n x("</div>") }</script>',
      '    <pre> <b>1</b>\n  2</pre>',
      '  </body>',
      '</html>',
    ].join('\n'),
  );
});

test('a non-breaking space is text, not indentation', () => {
  const inline = '<p><b>A</b>\u00a0<i>B</i></p>';
  for (const language of ['html', 'xml'])
    assert.equal(
      prettifyRawContent(`<div>${inline}</div>`, language),
      `<div>\n  ${inline}\n</div>`,
      language,
    );
});

test('unfinished and repetitive markup is refused or laid out in bounded time', () => {
  const size = 400_000;
  const started = performance.now();
  for (const content of [
    `<${'a'.repeat(size)}`,
    `<a ${'b'.repeat(size)}`,
    `<a ${'b="" '.repeat(size / 5)}`,
    `<a ${`"'`.repeat(size / 2)}`,
    `<r>${'<!x>'.repeat(size / 4)}</r`,
    '<script>'.repeat(size / 8),
  ])
    for (const language of ['html', 'xml'])
      assert.equal(prettifyRawContent(content, language), undefined);
  assert.ok(performance.now() - started < 2000, `${performance.now() - started} ms`);
});

test('markup that does not pair up is refused', () => {
  for (const content of [
    '<a><b></a></b>',
    '<a>',
    '</a>',
    'text <a/>',
    '<a><!-- </a>',
    '<a><1</a>',
    '<a b="></a>',
  ])
    assert.equal(prettifyRawContent(content, 'xml'), undefined, content);
});

test('large or explosively nested content is not laid out', () => {
  const big = JSON.stringify(['x'.repeat(RAW_PRETTIFY_MAX_CHARS)]);
  assert.equal(prettifyRawContent(big, 'json'), undefined);
  const depth = 5000;
  const nested = '['.repeat(depth) + ']'.repeat(depth);
  assert.equal(prettifyRawContent(nested, 'json'), undefined);
  assert.equal(prettifyRawContent('<a>'.repeat(depth) + '</a>'.repeat(depth), 'xml'), undefined);
  assert.ok(RAW_HIGHLIGHT_MAX_CHARS < RAW_PRETTIFY_MAX_CHARS);
});
