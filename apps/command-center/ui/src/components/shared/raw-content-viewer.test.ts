import assert from 'node:assert/strict';
import { test } from 'node:test';

import { onHighlighterReady, preloadCodeLanguage } from '../../utils/code-highlight.js';
import { prettifyRawContent, RAW_HIGHLIGHT_MAX_CHARS } from '../../utils/raw-content-format.js';

import { rawContentView, renderRawContentView } from './raw-content-viewer.js';

const ATTACK = '<script>alert(1)</script>\n<img src=x onerror=alert(1)>';
const SOURCES: Record<string, string> = {
  markdown: `# T\n\n${ATTACK}\n\n\`\`\`html\n${ATTACK}\n\`\`\`\n`,
  html: `<div>\n${ATTACK}\n</div>`,
  xml: `<r a="&quot;">\n${ATTACK}\n<![CDATA[${ATTACK}]]></r>`,
  json: JSON.stringify({ [ATTACK]: ATTACK }),
  // A language the highlighter does not have falls back to its plain text.
  'no-such-language': ATTACK,
};

/** The text a browser shows for `markup`, which must hold nothing but the highlighter's own tags. */
function shownText(markup: string): string {
  const text = markup.replace(
    /<(?:\/?(?:pre|code|span)|(?:pre|code|span)(?: [a-z]+="[^"<>]*")+)>/g,
    '',
  );
  assert.doesNotMatch(text, /</, 'only pre, code and span tags');
  assert.doesNotMatch(markup, /<[^>]*\son\w+=/i, 'no event handler attribute');
  const named: Record<string, string> = { lt: '<', gt: '>', quot: '"', amp: '&' };
  // One pass, so an escaped `&quot;` in the source is not decoded twice.
  return text.replace(/&(?:#x([0-9a-f]+)|(lt|gt|quot|amp));/gi, (_, hex: string, name: string) =>
    hex ? String.fromCodePoint(parseInt(hex, 16)) : named[name]!,
  );
}

test('markup in every format is shown as escaped tokens, raw and prettified', async () => {
  for (const [language, source] of Object.entries(SOURCES)) {
    await preloadCodeLanguage(language);
    for (const text of [source, prettifyRawContent(source, language) ?? source]) {
      const { highlighted } = rawContentView(text, language);
      assert.ok(highlighted, language);
      assert.equal(shownText(highlighted), text, language);
    }
  }
});

test('highlighting keeps every line end of the source', async () => {
  await preloadCodeLanguage('json');
  const mixed = '{\r\n"a": 1,\n"b": 2\r\n}\r\n';
  const { highlighted } = rawContentView(mixed, 'json');
  assert.ok(highlighted);
  assert.doesNotMatch(highlighted, /\r/, 'a literal CR would be lost in parsing');
  assert.equal(shownText(highlighted), mixed);
  assert.deepEqual(rawContentView('{\r}', 'json'), { text: '{\r}', pending: false });
});

test('text is plain until its language loads, then highlighted', async () => {
  const first = rawContentView('a: 1', 'yaml');
  assert.deepEqual(first, { text: 'a: 1', highlighted: undefined, pending: true });
  // Plain text is bound as text, never as markup.
  assert.match(
    renderRawContentView(first).strings.join('?'),
    /<pre data-testid="raw-content">\?<\/pre>/,
  );
  await new Promise<void>((resolve) => {
    const stop = onHighlighterReady(() => {
      stop();
      resolve();
    });
  });
  const ready = rawContentView('a: 1', 'yaml');
  assert.equal(ready.pending, false);
  assert.match(ready.highlighted ?? '', /<span/);
});

test('plain and very large text skips the highlighter', () => {
  const large = 'x'.repeat(RAW_HIGHLIGHT_MAX_CHARS + 1);
  assert.deepEqual(rawContentView('log', 'text'), { text: 'log', pending: false });
  assert.deepEqual(rawContentView(large, 'json'), { text: large, pending: false });
});
