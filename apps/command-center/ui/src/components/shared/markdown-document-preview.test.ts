import assert from 'node:assert/strict';
import { test } from 'node:test';

import { html, type TemplateResult } from 'lit';

import { type MarkdownDocumentView, renderMarkdownDocument } from './markdown-document-preview.js';

function isTemplate(value: unknown): value is TemplateResult {
  return typeof value === 'object' && value !== null && 'strings' in value && 'values' in value;
}

/** The template's static markup with its values inlined, depth-first. */
function flatten(value: unknown): string {
  if (Array.isArray(value)) return value.map(flatten).join('');
  if (!isTemplate(value)) return typeof value === 'function' ? '' : String(value);
  return value.strings.reduce((out, part, index) => {
    const next = index < value.values.length ? flatten(value.values[index]) : '';
    return out + part + next;
  }, '');
}

function clickHandlers(value: unknown, out: Array<() => void> = []): Array<() => void> {
  if (Array.isArray(value)) value.forEach((entry) => clickHandlers(entry, out));
  else if (isTemplate(value))
    value.values.forEach((entry, index) => {
      if (typeof entry === 'function' && /@click=$/.test(value.strings[index]))
        out.push(entry as () => void);
      else clickHandlers(entry, out);
    });
  return out;
}

test('raw view shows the markdown verbatim as text, never as HTML', () => {
  const markdown = '# Title\n\n<script>alert(1)</script>\n';
  const result = renderMarkdownDocument({
    markdown,
    view: 'raw',
    onViewChange: () => undefined,
    testIdPrefix: 'drops',
  });
  const markup = flatten(result);
  assert.match(markup, /<pre class="md-doc-raw"># Title\n\n<script>alert\(1\)<\/script>\n<\/pre>/);
  assert.doesNotMatch(markup, /\.innerHTML/);
  assert.match(markup, /aria-pressed=false\s+data-testid="drops-markdown-rendered"/);
  assert.match(markup, /aria-pressed=true\s+data-testid="drops-markdown-raw"/);
});

test('the toggle buttons report Rendered then Raw, and extra actions render in the bar', () => {
  const seen: MarkdownDocumentView[] = [];
  const result = renderMarkdownDocument({
    markdown: 'text',
    view: 'raw',
    onViewChange: (view) => seen.push(view),
    testIdPrefix: 'drops',
    actions: html`<button>Copy markdown</button>`,
  });
  for (const click of clickHandlers(result)) click();
  assert.deepEqual(seen, ['rendered', 'raw']);
  assert.match(flatten(result), /<button>Copy markdown<\/button>/);
});
