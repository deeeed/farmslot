import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { mock } from 'node:test';

import { XTERM_CSS, XTERM_FIT_JS, XTERM_JS } from '../generated/xterm-assets';

mock.module('react-native', {
  namedExports: { StyleSheet: { create: (sheet: unknown) => sheet }, View: () => null },
});
mock.module('react-native-webview', { defaultExport: () => null });

const page = async () => (await import('./XtermTerminalView')).terminalHtml();

/** URLs inside xterm's own files that name something and are never fetched. */
const INERT_URLS = new Set([
  'http://www.w3.org/1999/xhtml',
  'http://www.w3.org/2000/svg',
  'https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts',
  'http://bellard.org/jslinux/',
  'https://github.com/chjj/term.js',
]);

test('the terminal page loads no remote script, style or other resource', async () => {
  const html = await page();
  assert.doesNotMatch(html, /<script[^>]*\ssrc\s*=/i);
  assert.doesNotMatch(html, /<(?:link|img|iframe|base|object|embed)\b/i);
  assert.doesNotMatch(html, /@import|url\(\s*["']?(?:https?:)?\/\//i);
  assert.doesNotMatch(html, /jsdelivr|unpkg|cdnjs/i);
  const urls = html.match(/https?:\/\/[^\s"'`)<]+/g) ?? [];
  assert.deepEqual(
    urls.filter((url) => !INERT_URLS.has(url)),
    [],
  );
});

test('the terminal page embeds the published xterm 6.0.0 and fit addon 0.11.0 files', async () => {
  const html = await page();
  // sha256 of each file in the npm package; a wrong or truncated copy fails here.
  const published: Array<[tag: string, content: string, sha256: string]> = [
    ['script', XTERM_JS, '14903579ff54664cd72f8e8699e6961a6272c21863ec1c3b118cdc8af5d4a972'],
    ['script', XTERM_FIT_JS, 'ba3ea256ce0620a0992a197d6c9baea64823fc93d8da07a9e366ca9943c18527'],
    ['style', XTERM_CSS, '854a7c0fb70e8b1a083c16797ab827299fb18744f5ad34f227b48337e33293c6'],
  ];
  for (const [tag, content, sha256] of published) {
    assert.equal(createHash('sha256').update(content).digest('hex'), sha256);
    assert.ok(html.includes(`<${tag}>${content}</${tag}>`), `${tag} is not embedded verbatim`);
    // Either would end the inline element early or change how the rest of it parses.
    assert.doesNotMatch(content, /<\/(?:script|style)|<!--/i);
  }
});

test('the embedded scripts define what the page boots from', () => {
  const load = (code: string) => {
    const module = { exports: {} as Record<string, unknown> };
    new Function('module', 'exports', code)(module, module.exports);
    return module.exports;
  };
  assert.equal(typeof load(XTERM_JS).Terminal, 'function');
  assert.equal(typeof load(XTERM_FIT_JS).FitAddon, 'function');
});
