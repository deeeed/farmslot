import assert from 'node:assert/strict';
import { test } from 'node:test';

import DOMPurify, { type Config as DOMPurifyConfig } from 'dompurify';
import { unsafeHTML } from 'lit/directives/unsafe-html.js';

import {
  renderSafeHtml,
  renderSanitizedHtml,
  SAFE_MEDIA_URI_REGEXP,
  sanitizeHtml,
} from './safe-html.js';

test('sanitizeHtml forwards options and forces string output when DOMPurify.sanitize is available', (t) => {
  const original = Reflect.get(DOMPurify, 'sanitize');
  let capturedInput = '';
  let capturedConfig: DOMPurifyConfig | undefined;
  Reflect.set(DOMPurify, 'sanitize', (input: string, config?: DOMPurifyConfig) => {
    capturedInput = input;
    capturedConfig = config;
    return `<clean>${input}</clean>`;
  });
  t.after(() => {
    Reflect.set(DOMPurify, 'sanitize', original);
  });

  const result = sanitizeHtml('<a href="blob:img" target="_blank">proof</a>', {
    allowBlobUrls: true,
    allowTargetAttr: true,
  });

  assert.equal(result, '<clean><a href="blob:img" target="_blank">proof</a></clean>');
  assert.equal(capturedInput, '<a href="blob:img" target="_blank">proof</a>');
  assert.equal(capturedConfig?.RETURN_DOM, false);
  assert.equal(capturedConfig?.RETURN_DOM_FRAGMENT, false);
  assert.equal(capturedConfig?.ALLOWED_URI_REGEXP, SAFE_MEDIA_URI_REGEXP);
  assert.deepEqual(capturedConfig?.ADD_ATTR, ['target']);
});

test('sanitizeHtml neutralizes scripts, event handlers, and dangerous URIs in headless Node fallback', () => {
  const dirty =
    '<div class="d2h-wrapper"><script>alert(1)</script><img src="x" onerror="alert(2)"><a href="javascript:alert(3)">click</a><iframe src="https://evil.example"></iframe><span>safe</span></div>';
  const cleaned = sanitizeHtml(dirty);

  assert.doesNotMatch(cleaned, /<script/i);
  assert.doesNotMatch(cleaned, /onerror=/i);
  assert.doesNotMatch(cleaned, /javascript:/i);
  assert.doesNotMatch(cleaned, /<iframe/i);
  assert.match(cleaned, /class="d2h-wrapper"/);
  assert.match(cleaned, /<span>safe<\/span>/);
});

test('sanitizeHtml blocks blob: URLs by default and allows them only when opted in', () => {
  const html = '<img src="blob:https://example.test/123" alt="proof">';
  assert.doesNotMatch(sanitizeHtml(html), /blob:/);
  assert.match(
    sanitizeHtml(html, { allowBlobUrls: true }),
    /src="blob:https:\/\/example\.test\/123"/,
  );
  assert.equal(SAFE_MEDIA_URI_REGEXP.test('blob:https://example.test/123'), true);
  assert.equal(SAFE_MEDIA_URI_REGEXP.test('https://example.test/img.png'), true);
  // Relative paths containing slashes and digits must remain allowed (regression for character-class hyphen range).
  for (const relativeUrl of [
    'screenshots/after.png',
    'report2.png',
    'foo/bar.md',
    'v1',
    './a/b.png',
    '../c.png',
    '/api/run-artifact?path=a.png',
  ]) {
    assert.equal(
      SAFE_MEDIA_URI_REGEXP.test(relativeUrl),
      true,
      `expected relative URL to match SAFE_MEDIA_URI_REGEXP: ${relativeUrl}`,
    );
  }
  for (const dangerousUrl of [
    'javascript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
  ]) {
    assert.equal(
      SAFE_MEDIA_URI_REGEXP.test(dangerousUrl),
      false,
      `expected dangerous URL to be rejected by SAFE_MEDIA_URI_REGEXP: ${dangerousUrl}`,
    );
  }
});

test('sanitizeHtml fails closed by escaping markup when document exists without DOMPurify.sanitize', (t) => {
  const originalSanitize = Reflect.get(DOMPurify, 'sanitize');
  const hadDocument = 'document' in globalThis;
  const originalDocument = Reflect.get(globalThis, 'document');
  Reflect.set(DOMPurify, 'sanitize', undefined);
  Reflect.set(globalThis, 'document', {});
  t.after(() => {
    Reflect.set(DOMPurify, 'sanitize', originalSanitize);
    if (hadDocument) {
      Reflect.set(globalThis, 'document', originalDocument);
    } else {
      Reflect.deleteProperty(globalThis, 'document');
    }
  });

  const escaped = sanitizeHtml('<img src=x onerror=alert(1)>');
  assert.equal(escaped, '&lt;img src=x onerror=alert(1)&gt;');
});

test('renderSafeHtml and renderSanitizedHtml wrap sanitized HTML in Lit unsafeHTML directive', () => {
  const safeMarkup = '<p>Proof</p><img src="blob:proof">';
  assert.deepEqual(renderSafeHtml(safeMarkup, { allowBlobUrls: true }), unsafeHTML(safeMarkup));
  assert.deepEqual(renderSafeHtml('<p>ok</p><script>bad()</script>'), unsafeHTML('<p>ok</p>'));
  assert.deepEqual(
    renderSanitizedHtml(sanitizeHtml('<p>memoized</p>')),
    unsafeHTML('<p>memoized</p>'),
  );
});
