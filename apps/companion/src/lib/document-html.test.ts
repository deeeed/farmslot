import assert from 'node:assert/strict';
import test from 'node:test';

import { ARTIFACT_HTML_CSP } from '@farmslot/review-dispatch';

import {
  isolatedReportHtml,
  nativeHtmlNavigation,
  REPORT_DOCUMENT_BASE,
  reportArtifactResolver,
  reportNavigation,
  webViewTapped,
} from './document-html';

// Paths and links taken from QA run 9c211c1e's retained report.
const resolve = reportArtifactResolver(
  [
    'artifacts/report.html',
    'artifacts/cases/qa-47016-reverse-run-2/trace.json',
    'artifacts/cases/qa-47016-reverse-run-2/videos/recipe-run.mp4',
  ],
  'artifacts/report.html',
);

test('report videos open the existing artifact player through a user-initiated link', () => {
  const source =
    '<video controls src="cases/qa-47016-reverse-run-2/videos/recipe-run.mp4"></video>';
  const html = isolatedReportHtml(source, resolve);
  assert.doesNotMatch(html, /<video\b/);
  assert.match(
    html,
    /data-report-video href="cases\/qa-47016-reverse-run-2\/videos\/recipe-run.mp4">Play video/,
  );
  assert.deepEqual(
    reportNavigation(
      `${REPORT_DOCUMENT_BASE}cases/qa-47016-reverse-run-2/videos/recipe-run.mp4`,
      resolve,
      true,
    ),
    { kind: 'artifact', path: 'artifacts/cases/qa-47016-reverse-run-2/videos/recipe-run.mp4' },
  );
  assert.deepEqual(
    reportNavigation(
      `${REPORT_DOCUMENT_BASE}cases/qa-47016-reverse-run-2/videos/recipe-run.mp4`,
      resolve,
      false,
    ),
    { kind: 'blocked' },
  );
});

test('the report carries the shared artifact CSP and keeps no authored meta tag', () => {
  const html = isolatedReportHtml(
    '<!doctype html><html><head><meta http-equiv="refresh" content="0;url=https://example.com"><style>p{}</style></head><body><p>x</p></body></html>',
  );
  assert.match(
    html,
    new RegExp(
      `<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${ARTIFACT_HTML_CSP.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"><style>`,
    ),
  );
  assert.doesNotMatch(html, /refresh/i);
  assert.match(isolatedReportHtml('<p>no head</p>'), /^<meta charset="utf-8">/);
});

test('a refresh cannot survive by encoding, quoting or splitting its tag', () => {
  for (const source of [
    '<head><meta http-equiv="re&#102;resh" content="0;url=https://example.com"></head>',
    '<head><meta content="a>b" http-equiv=refresh></head>',
    '<head><me<meta charset="utf-8">ta http-equiv=refresh content="0;url=https://example.com"></head>',
    '<head><META HTTP-EQUIV=Refresh CONTENT="0;url=https://example.com"></head>',
  ]) {
    const html = isolatedReportHtml(source);
    assert.equal(html.match(/<meta\b/gi)?.length, 3, source);
    assert.doesNotMatch(html, /<meta\b[^>]*http-equiv\s*=\s*["']?re/i, source);
  }
});

test('in-page anchors and the initial load stay in the report', () => {
  assert.deepEqual(reportNavigation(REPORT_DOCUMENT_BASE, resolve, false), { kind: 'document' });
  assert.deepEqual(reportNavigation(`${REPORT_DOCUMENT_BASE}#report-findings`, resolve, true), {
    kind: 'document',
  });
});

test('a tapped evidence link opens the retained artifact it names', () => {
  assert.deepEqual(
    reportNavigation(
      `${REPORT_DOCUMENT_BASE}cases/qa-47016-reverse-run-2/trace.json`,
      resolve,
      true,
    ),
    { kind: 'artifact', path: 'artifacts/cases/qa-47016-reverse-run-2/trace.json' },
  );
  assert.deepEqual(
    reportNavigation(
      `${REPORT_DOCUMENT_BASE}cases/qa-47016-reverse-run-2/videos/recipe-run.mp4`,
      resolve,
      true,
    ),
    { kind: 'artifact', path: 'artifacts/cases/qa-47016-reverse-run-2/videos/recipe-run.mp4' },
  );
  assert.deepEqual(reportNavigation(`${REPORT_DOCUMENT_BASE}cases/missing.json`, resolve, true), {
    kind: 'blocked',
  });
});

test('web links open outside only on a tap; everything else is refused', () => {
  const pr = 'https://github.com/MetaMask/metamask-extension/pull/47016';
  assert.deepEqual(reportNavigation(pr, resolve, true), { kind: 'external', url: pr });
  assert.deepEqual(reportNavigation(pr, resolve, false), { kind: 'blocked' });
  for (const url of [
    'https://farmslot-report.invalid/secret',
    'https://user:pass@example.com/',
    'farmslot-development:///run/other',
    'javascript:alert(1)',
    'file:///etc/hosts',
  ])
    assert.deepEqual(reportNavigation(url, resolve, true), { kind: 'blocked' }, url);
});

test('a session HTML file renders behind the artifact CSP with its meta tags removed', () => {
  const html = isolatedReportHtml(
    '<html><head><meta http-equiv="refresh" content="0;url=https://evil.test"><title>T</title></head><body>hi</body></html>',
  );
  assert.doesNotMatch(html, /refresh|evil\.test/);
  assert.ok(html.includes(`content="${ARTIFACT_HTML_CSP}"`));
  assert.match(html, /^<html><head><meta charset="utf-8">/);
});

test('session HTML navigation keeps the page, hands taps to the link opener and blocks the rest', () => {
  const cases: [string, boolean, ReturnType<typeof nativeHtmlNavigation>][] = [
    [REPORT_DOCUMENT_BASE, false, { kind: 'document' }],
    ['about:blank', false, { kind: 'document' }],
    [`${REPORT_DOCUMENT_BASE}#results`, true, { kind: 'document' }],
    ['https://example.com/a?b=1', true, { kind: 'open', href: 'https://example.com/a?b=1' }],
    ['farmslot://drops/abc', true, { kind: 'open', href: 'farmslot://drops/abc' }],
    [
      'file:///Users/me/repo/a.ts#L3',
      true,
      { kind: 'open', href: 'file:///Users/me/repo/a.ts#L3' },
    ],
    [
      `${REPORT_DOCUMENT_BASE}sub/other%20page.html#L2`,
      true,
      { kind: 'open', href: 'sub/other page.html#L2' },
    ],
    [`${REPORT_DOCUMENT_BASE}bad%E0`, true, { kind: 'blocked' }],
    ['https://farmslot-report.invalid/escaped.html', true, { kind: 'blocked' }],
    ['javascript:alert(1)', true, { kind: 'blocked' }],
    ['data:text/html,<b>x</b>', true, { kind: 'blocked' }],
    ['intent://scan#Intent;end', true, { kind: 'blocked' }],
    ['https://user@example.com/', true, { kind: 'blocked' }],
    ['https://example.com/redirect', false, { kind: 'blocked' }],
    ['farmslot://drops/abc', false, { kind: 'blocked' }],
    [`${REPORT_DOCUMENT_BASE}other.html`, false, { kind: 'blocked' }],
  ];
  for (const [url, tapped, expected] of cases)
    assert.deepEqual(nativeHtmlNavigation(url, tapped), expected, `${url} tapped=${tapped}`);
});

test('a tap is a top-frame click on iOS and any top-frame navigation on Android', () => {
  assert.equal(webViewTapped({ isTopFrame: true, navigationType: 'click' }, 'ios'), true);
  assert.equal(webViewTapped({ isTopFrame: true, navigationType: 'other' }, 'ios'), false);
  assert.equal(webViewTapped({ isTopFrame: false, navigationType: 'click' }, 'ios'), false);
  assert.equal(webViewTapped({ navigationType: 'other' }, 'android'), true);
  assert.equal(webViewTapped({ isTopFrame: false }, 'android'), false);
});
