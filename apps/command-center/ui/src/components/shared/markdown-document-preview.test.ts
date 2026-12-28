import assert from 'node:assert/strict';
import { test } from 'node:test';

import DOMPurify from 'dompurify';
import { html, type TemplateResult } from 'lit';

import {
  applyPreservedMarkdownWrap,
  type MarkdownCodeBlockElement,
  type MarkdownDocumentView,
  type MarkdownWrapContainer,
  onMarkdownDocumentClick,
  recordMarkdownCodeWrap,
  renderMarkdownDocument,
  renderMarkdownDocumentBody,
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

// DOMPurify needs a DOM and leaves `sanitize` undefined in node (see utils/markdown.test.ts).
// The identity only lets the always-mounted rendered view build; sanitizing is proven over CDP.
assert.equal(DOMPurify.isSupported, false);
Reflect.set(DOMPurify, 'sanitize', (value: string) => value);

const SOURCE = '# Title\n\n<script>alert(1)</script>\n';

/** The `?hidden` value bound right after each body's `data-testid`. */
function hiddenFlags(markup: string) {
  const flag = (id: string) =>
    new RegExp(`data-testid="drops-markdown-${id}"\\s+\\?hidden=(true|false)`).exec(markup)?.[1];
  return { rendered: flag('rendered-body'), raw: flag('raw-body') };
}

test('both views stay mounted and the toggle only flips their hidden bindings', () => {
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
      /<raw-content-viewer\s+\.content=# Title\n\n<script>alert\(1\)<\/script>\n\s+\.mimeType=text\/markdown/,
    );
  }
  // Only a Raw view that shows is highlighted.
  assert.match(raw, /\.active=true/);
  assert.match(rendered, /\.active=false/);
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

test('renderMarkdownDocumentBody shares rendered markup, classes, and code-block click handler', () => {
  const result = renderMarkdownDocumentBody({
    markdown: '# Workspace Doc\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n```ts\nconst x = 1;\n```',
    testId: 'workspace-markdown',
  });
  const markup = flatten(result);
  assert.match(markup, /class="md-doc-body md-doc-rendered"/);
  assert.match(markup, /data-testid="workspace-markdown"/);
  assert.match(markup, /\?hidden=false/);
  assert.match(markup, /<h1>Workspace Doc<\/h1>/);
  assert.match(markup, /<table>[\s\S]*<td>1<\/td>[\s\S]*<td>2<\/td>[\s\S]*<\/table>/);
  assert.match(markup, /class="cm-code"/);
  assert.ok(result.values.includes(onMarkdownDocumentClick));
});

test('applyPreservedMarkdownWrap keeps reader Wrap choice across innerHTML refreshes and resets on a new document', () => {
  const makeBlock = () => {
    const blockAttrs = new Map<string, string>([['data-wrap', 'true']]);
    const btnAttrs = new Map<string, string>([['aria-pressed', 'true']]);
    const block: MarkdownCodeBlockElement & {
      blockAttrs: Map<string, string>;
      btnAttrs: Map<string, string>;
    } = {
      blockAttrs,
      btnAttrs,
      setAttribute: (name, value) => {
        blockAttrs.set(name, value);
      },
      querySelector: (sel) =>
        sel === '[data-code-action="wrap"]'
          ? {
              setAttribute: (name, value) => {
                btnAttrs.set(name, value);
              },
            }
          : null,
    };
    return block;
  };

  let blocks = [makeBlock()];
  const container: MarkdownWrapContainer = {
    querySelectorAll: (sel) => (sel === '.cm-code' ? blocks : []),
  };

  const docA = '```py\nprint(1)\n```';
  applyPreservedMarkdownWrap(container, docA);
  recordMarkdownCodeWrap(container, 0, false);

  // Simulated .innerHTML replacement after highlighter grammar finishes loading.
  blocks = [makeBlock()];
  applyPreservedMarkdownWrap(container, docA);
  assert.equal(blocks[0]!.blockAttrs.get('data-wrap'), 'false');
  assert.equal(blocks[0]!.btnAttrs.get('aria-pressed'), 'false');

  // Switching to a different document resets the preserved Wrap state.
  blocks = [makeBlock()];
  applyPreservedMarkdownWrap(container, '```py\nprint(2)\n```');
  assert.equal(blocks[0]!.blockAttrs.get('data-wrap'), 'true');
  assert.equal(blocks[0]!.btnAttrs.get('aria-pressed'), 'true');
});
