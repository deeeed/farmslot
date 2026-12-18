import assert from 'node:assert/strict';
import { test } from 'node:test';

import DOMPurify from 'dompurify';
import { html, type TemplateResult } from 'lit';

import {
  type MarkdownDocumentView,
  onMarkdownDocumentClick,
  renderMarkdownDocument,
} from './markdown-document-preview.js';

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
      // The rendered body's delegated code-block listener is not a toggle button.
      if (entry === onMarkdownDocumentClick) return;
      if (typeof entry === 'function' && /@click=$/.test(value.strings[index]))
        out.push(entry as () => void);
      else clickHandlers(entry, out);
    });
  return out;
}

// DOMPurify needs a DOM and leaves `sanitize` undefined in node (see utils/markdown.test.ts);
// the identity stands in so the chat renderer's own escaping is what these assertions see.
assert.equal(DOMPurify.isSupported, false);
Reflect.set(DOMPurify, 'sanitize', (value: string) => value);

const SOURCE = '# Title\n\n<script>alert(1)</script>\n';

/** The `?hidden` value bound right after each body's `data-testid`. */
function hiddenFlags(markup: string) {
  const flag = (id: string) =>
    new RegExp(`data-testid="drops-markdown-${id}"\\s+\\?hidden=(true|false)`).exec(markup)?.[1];
  return { rendered: flag('rendered-body'), raw: flag('raw-body') };
}

test('both views stay mounted; the toggle only hides one, so rendered DOM state survives Raw', () => {
  const render = (view: MarkdownDocumentView) =>
    flatten(
      renderMarkdownDocument({
        markdown: SOURCE,
        view,
        onViewChange: () => undefined,
        testIdPrefix: 'drops',
      }),
    );
  const raw = render('raw');
  const rendered = render('rendered');
  assert.deepEqual(hiddenFlags(raw), { rendered: 'true', raw: 'false' });
  assert.deepEqual(hiddenFlags(rendered), { rendered: 'false', raw: 'true' });
  for (const markup of [raw, rendered]) {
    assert.match(
      markup,
      /<pre class="md-doc-raw"># Title\n\n<script>alert\(1\)<\/script>\n<\/pre>/,
    );
    assert.match(markup, /<h1>Title<\/h1>/);
    assert.match(markup, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  }
  assert.match(raw, /aria-pressed=false\s+data-testid="drops-markdown-rendered"/);
  assert.match(raw, /aria-pressed=true\s+data-testid="drops-markdown-raw"/);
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
