import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import test from 'node:test';
import vm from 'node:vm';

import { createDropReviewGrants, renderDropReview, reviewParentOrigin } from './drop-review.js';
import { DropNestingError, staticReviewHtml } from './drop-review-html.js';

const drop = { id: 'd1', sha256: 'a'.repeat(64) };
const ORIGIN = 'http://localhost:5174';

const copyOf = async (source: string) => {
  const { doctype, html } = await staticReviewHtml(source);
  return `${doctype}${html}`;
};

test('a review grant is bound to its drop, version, page and minute', () => {
  let now = 1_000;
  const grants = createDropReviewGrants(() => now);
  const grant = grants.issue(drop, ORIGIN);
  const token = new URL(grant.reviewUrl, 'http://gateway').searchParams.get('_fs_drop')!;
  assert.equal(grants.verify(token, drop)?.parentOrigin, ORIGIN);
  assert.equal(grants.verify(token, drop)?.nonce, grant.nonce);
  assert.notEqual(grants.issue(drop, ORIGIN).nonce, grant.nonce, 'a fresh nonce per load');

  assert.equal(grants.verify(token, { ...drop, id: 'd2' }), undefined);
  assert.equal(grants.verify(token, { ...drop, sha256: 'b'.repeat(64) }), undefined);
  assert.equal(createDropReviewGrants(() => now).verify(token, drop), undefined, 'another key');
  const [payload, mac] = token.split('.');
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  claims[4] = 'https://evil.example';
  const forged = Buffer.from(JSON.stringify(claims)).toString('base64url');
  assert.equal(grants.verify(`${forged}.${mac}`, drop), undefined, 'a changed origin');
  now += 60_001;
  assert.equal(grants.verify(token, drop), undefined, 'expired');
});

test('the static copy drops what runs, loads a page, submits or navigates', async () => {
  const html = await copyOf(`<!doctype html><html lang="en"><head>
    <base href="https://evil.example/"><meta http-equiv="refresh" content="0;url=https://evil.example">
    <META HTTP-EQUIV=Refresh CONTENT="1"><link rel="stylesheet" href="https://evil.example/a.css">
    <link rel="prefetch" href="https://evil.example"><script>alert(1)</script></head>
    <body onload="alert(1)"><iframe src="https://evil.example" srcdoc="<b>x</b>"></iframe>
    <object data="x"></object><embed src="x"><noscript><meta http-equiv="refresh" content="0"></noscript>
    <form action="https://evil.example" target="_top"><button formaction="https://evil.example">Go</button></form>
    <a id="out" href="https://evil.example" ping="https://evil.example" target="_blank">out</a>
    <a href="javascript:alert(1)">js</a><a href="#here">here</a>
    <img src="https://evil.example/x.png" srcset="https://evil.example/y.png 2x" onerror="alert(1)">
    <svg><a xlink:href="https://evil.example"><text>t</text></a><set attributeName="href" to="https://evil.example"/><circle r="1"/></svg>
    </body></html>`);
  assert.doesNotMatch(
    html,
    /evil\.example|<script|<base|<iframe|<object|<embed|<noscript|<set|http-equiv|javascript:|\son\w+=|action=|target=/iu,
  );
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<a id="out" href="#">out<\/a>/);
  assert.match(html, /<a href="#here">here<\/a>/);
  assert.match(html, /<button form="">Go<\/button><\/form>/);
  assert.match(html, /<circle r="1"><\/circle><\/svg>/);
});

test('the static copy keeps the page as it looks, and its element positions', async () => {
  assert.equal(
    await copyOf(
      '<!doctype html><meta name="viewport" content="width=device-width"><style>a > b{color:red}</style>' +
        '<p class="x" style="margin:0">1 &lt; 2 &amp; 3<br>two</p><script>x()</script><p>last</p>' +
        '<img alt="dot" src="data:image/png;base64,AA=="><input value="v">',
    ),
    '<!doctype html><meta name="viewport" content="width=device-width"><style>a > b{color:red}</style>' +
      '<p class="x" style="margin:0">1 &lt; 2 &amp; 3<br>two</p><template></template><p>last</p>' +
      '<img alt="dot" src="data:image/png;base64,AA=="><input value="v" form="">',
  );
  assert.equal((await staticReviewHtml('<p>quirks')).doctype, '');
  assert.equal((await staticReviewHtml('<!doctype html foo<x><p>')).doctype, '');
});

test('no name or field in the copy can stand in for a DOM property the inspector uses', async () => {
  assert.equal(
    await copyOf(
      '<form name="body"><input name="checkVisibility" form="f"><img name="querySelector"></form>',
    ),
    '<form><input name="checkVisibility" form=""><img></form>',
  );
});

test('each radio group keeps the one it had checked, and no name is made up', async () => {
  const radio = (id: string, extra = '') =>
    `<input type="radio" id="${id}" name="plan" checked${extra}>`;
  /** `id:name` of what is checked; browsers check one radio per name, so names must differ. */
  const checked = async (source: string) =>
    [...(await copyOf(source)).matchAll(/<input[^>]*>/gu)]
      .filter(([tag]) => tag.includes(' checked'))
      .map(
        ([tag]) => `${/ id="(\w+)"/u.exec(tag)?.[1]}:${/ name="([^"]*)"/u.exec(tag)?.[1] ?? ''}`,
      );
  assert.deepEqual(
    await checked(`<form>${radio('a')}${radio('b')}</form><form>${radio('c')}</form>${radio('d')}`),
    ['b:plan', 'c:', 'd:'],
  );
  assert.deepEqual(
    await checked(
      `<form id="x">${radio('a')}${radio('b', ' form="y"')}</form>` +
        `<form id="y">${radio('c')}</form>`,
    ),
    ['a:plan', 'c:'],
    'an explicit owner, before that form is there',
  );
  assert.deepEqual(
    await checked(
      `${radio('a')}<form>${radio('b', ' form=""')}${radio('c', ' form="gone"')}</form>`,
    ),
    ['c:plan'],
    'no owner is one group, however it is written',
  );
});

test('a radio inside a template leaves the shown groups alone', async () => {
  const radio = (id: string) => `<input type="radio" id="${id}" name="plan" checked>`;
  const shown = (id: string) => `<input type="radio" id="${id}" name="plan" checked="" form="">`;
  const inside = `<template><form id="f">${radio('hidden')}</form></template>`;
  assert.ok((await copyOf(`${radio('a')}${inside}`)).startsWith(shown('a')), 'after it');
  assert.ok((await copyOf(`${inside}${radio('a')}`)).endsWith(shown('a')), 'before it');

  // The form around a template still owns what follows it, as a group of its own.
  const around = await copyOf(`<form>${radio('a')}${inside}${radio('b')}</form>${radio('c')}`);
  assert.doesNotMatch(around, /id="a"[^>]* checked/);
  assert.ok(around.includes(`${shown('b')}</form>`));
  // A form id that is only in a template owns nothing.
  const owner = radio('b').replace('>', ' form="f">');
  const orphan = await copyOf(`${inside}${radio('a')}${owner}`);
  assert.doesNotMatch(orphan, /id="a"[^>]* checked/);
});

test('an SVG image in a form keeps the id that <use> points at', async () => {
  const html = await copyOf(
    '<form><svg><image id="title"/><use href="#title"/></svg><img id="matches"><img id="photo"></form>',
  );
  assert.match(html, /<image id="title"[^>]*><\/image><use href="#title">/);

  // The frame's own code, over the images a browser would make of that markup.
  class Element {
    removed: string[] = [];
    constructor(readonly id: string) {}
    removeAttribute(name: string) {
      this.removed.push(name);
    }
  }
  class HTMLImageElement extends Element {}
  class HTMLFormElement {
    matches() {}
  }
  Object.defineProperty(HTMLFormElement.prototype, 'title', { value: '' });
  const images = [
    new Element('title'),
    new HTMLImageElement('matches'),
    new HTMLImageElement('photo'),
  ];
  const source = readFileSync(new URL('./drop-review-frame.js', import.meta.url), 'utf8');
  const code = /^function freeFormMethods\(\) \{[\s\S]*?^\}/mu.exec(source)?.[0];
  assert.ok(code);
  vm.runInNewContext(`${code} freeFormMethods();`, {
    document: { querySelectorAll: () => images },
    formImage: 'mark',
    HTMLImageElement,
    HTMLFormElement,
  });
  assert.deepEqual(
    images.map(({ removed }) => removed),
    [['mark'], ['mark', 'id'], ['mark']],
  );
});

test('only images a form owns are marked for the inspector', async () => {
  const html = await copyOf(
    '<img id="title"><table><tr><td><form><img id="matches"></form></td><td><img id="target"></td></tr></table>' +
      '<table><form><tr><td><img id="closest"></td></tr></form><tr><td><img id="name"></td></tr></table>',
  );
  const marked = [...html.matchAll(/<img id="(\w+)" data-farmslot-form-image="">/gu)];
  assert.deepEqual(
    marked.map(([, id]) => id),
    ['matches', 'closest'],
  );
});

test('a page nested too deep is refused before it costs time', async () => {
  const nested = (depth: number) => '<div>'.repeat(depth);
  assert.match((await staticReviewHtml(nested(512))).html, /^<div>/);
  await assert.rejects(staticReviewHtml(nested(100_000)), DropNestingError);
  await staticReviewHtml('<br><p>one</p>'.repeat(2000));
});

test('only an allowed page origin can be reported to', (t) => {
  const from = (origin?: string) =>
    reviewParentOrigin(
      Object.assign(new IncomingMessage(new Socket()), {
        headers: { host: 'gateway.example:7777', origin },
      }),
    );
  for (const origin of ['http://localhost:5174', 'http://127.0.0.1:5174', 'https://farmslot.io'])
    assert.equal(from(origin), origin);
  for (const origin of [undefined, 'null', 'https://127.example.org', 'https://evil.example'])
    assert.equal(from(origin), undefined);

  const configured = process.env.FARMSLOT_GATEWAY_ALLOWED_ORIGINS;
  t.after(() => {
    if (configured === undefined) delete process.env.FARMSLOT_GATEWAY_ALLOWED_ORIGINS;
    else process.env.FARMSLOT_GATEWAY_ALLOWED_ORIGINS = configured;
  });
  process.env.FARMSLOT_GATEWAY_ALLOWED_ORIGINS = 'https://127.example.org';
  assert.equal(
    from('https://127.example.org'),
    'https://127.example.org',
    'the operator listed it',
  );
});

test('markup hidden in raw text cannot come back as elements', async () => {
  // An SVG <style> is read as markup by a browser and as text by the parser.
  const svg = await copyOf(
    '<svg><style><meta http-equiv=refresh content=0><a href=//evil></style><title><base href=x></title></svg>',
  );
  assert.doesNotMatch(svg, /<meta|<base|<a /);
  const raw = await copyOf('<xmp><a href=//evil></xmp><textarea><base></textarea><plaintext><b>');
  assert.doesNotMatch(raw, /<xmp|<plaintext|<base|<a /);
  assert.match(await copyOf('<style>@media (width < 600px){a{b:c}}</style>'), /\(width < 600px\)/);
});

test('the page runs one script, allowed by its hash and safe from its own values', async () => {
  const claims = {
    dropId: 'd1',
    sha256: drop.sha256,
    nonce: 'n'.repeat(32),
    parentOrigin: 'http://localhost:5174',
  };
  const { html, csp } = await renderDropReview(
    Buffer.from('\ufeff<!doctype html><p>Hi</p><script>evil()</script>'),
    claims,
  );
  const text = html.toString('utf8');
  assert.equal(text.match(/<script/gu)?.length, 1);
  const script = /^<!doctype html><script>([\s\S]*?)<\/script><p>Hi<\/p>/u.exec(text)?.[1] ?? '';
  const hash = createHash('sha256').update(script).digest('base64');
  assert.ok(csp.includes(`script-src 'sha256-${hash}';`), 'the policy names this script');
  assert.doesNotThrow(() => new vm.Script(script), 'it parses');
  assert.ok(csp.startsWith("sandbox allow-scripts; default-src 'none';"));
  assert.match(csp, /base-uri 'none'; form-action 'none'; frame-ancestors 'self'/);
  assert.doesNotMatch(csp, /allow-same-origin|allow-popups|allow-forms|script-src[^;]*unsafe/);

  const odd = await renderDropReview(Buffer.from('x'), { ...claims, dropId: '</script><b>' });
  assert.equal(odd.html.toString('utf8').match(/<\/script>/gu)?.length, 1);
});
