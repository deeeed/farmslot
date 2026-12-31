import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { mock } from 'node:test';

import { XTERM_CSS, XTERM_FIT_JS, XTERM_JS, XTERM_LICENSES } from '../generated/xterm-assets';

mock.module('react-native', {
  namedExports: { StyleSheet: { create: (sheet: unknown) => sheet }, View: () => null },
});
mock.module('react-native-webview', { defaultExport: () => null });

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const page = async () => (await import('./XtermTerminalView')).terminalHtml();

test('the terminal page loads no remote script, style or other resource', async () => {
  let own = await page();
  // xterm's files and licenses name URLs they never fetch (SVG namespace, credits). They are pinned
  // by hash below, so the rest of the page may name none at all.
  for (const vendored of [XTERM_LICENSES, XTERM_CSS, XTERM_JS, XTERM_FIT_JS]) {
    assert.ok(own.includes(vendored));
    own = own.replace(vendored, '');
  }
  assert.doesNotMatch(own, /https?:|\/\/[\w-]+\.[\w-]+/i);
  assert.doesNotMatch(
    own,
    /<script[^>]*\ssrc\s*=|<(?:link|img|iframe|base|object|embed)\b|@import/i,
  );
});

test('the terminal page carries the xterm and fit addon license notices', async () => {
  assert.equal(
    sha256(XTERM_LICENSES),
    'b2a9210bd773f7afea7df5fd93f0d1164e09fe54ca872f72858f59230530eb07',
  );
  assert.ok((await page()).includes(`<!-- ${XTERM_LICENSES} -->`));
});

test('the terminal page embeds the published xterm 6.0.0 and fit addon 0.11.0 files', async () => {
  const html = await page();
  // sha256 of each file in the npm package; a wrong or truncated copy fails here.
  const published: Array<[tag: string, content: string, hash: string]> = [
    ['script', XTERM_JS, '14903579ff54664cd72f8e8699e6961a6272c21863ec1c3b118cdc8af5d4a972'],
    ['script', XTERM_FIT_JS, 'ba3ea256ce0620a0992a197d6c9baea64823fc93d8da07a9e366ca9943c18527'],
    ['style', XTERM_CSS, '854a7c0fb70e8b1a083c16797ab827299fb18744f5ad34f227b48337e33293c6'],
  ];
  for (const [tag, content, hash] of published) {
    assert.equal(sha256(content), hash);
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
