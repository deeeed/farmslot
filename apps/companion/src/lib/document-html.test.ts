import assert from 'node:assert/strict';
import test from 'node:test';

import { ARTIFACT_HTML_CSP } from '@farmslot/review-dispatch';

import {
  isolatedReportHtml,
  nativeHtmlDocumentBase,
  nativeHtmlNavigation,
  REPORT_DOCUMENT_BASE,
  reportArtifactResolver,
  reportNavigation,
  webViewTapped,
} from './document-html';
import { nativeLinkedFileLocation, nativeResolvedFilePath } from './native-workspace-target';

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

test('session HTML navigation keeps the page and blocks untapped loads and other schemes', () => {
  const base = nativeHtmlDocumentBase('docs/guide/page.html');
  const cases: [string, boolean, ReturnType<typeof nativeHtmlNavigation>][] = [
    [base, false, { kind: 'document' }],
    ['about:blank', false, { kind: 'document' }],
    [`${base}#results`, true, { kind: 'document' }],
    ['https://example.com/a?b=1', true, { kind: 'open', href: 'https://example.com/a?b=1' }],
    ['farmslot://drops/abc', true, { kind: 'open', href: 'farmslot://drops/abc' }],
    ['javascript:alert(1)', true, { kind: 'blocked' }],
    ['data:text/html,<b>x</b>', true, { kind: 'blocked' }],
    ['intent://scan#Intent;end', true, { kind: 'blocked' }],
    ['https://user@farmslot-report.invalid/x.md', true, { kind: 'blocked' }],
    [`${base}bad%E0.md`, true, { kind: 'blocked' }],
    [`${base}nul%00.md`, true, { kind: 'blocked' }],
    ['https://example.com/redirect', false, { kind: 'blocked' }],
    [`${base}other.html`, false, { kind: 'blocked' }],
  ];
  for (const [url, tapped, expected] of cases)
    assert.deepEqual(nativeHtmlNavigation(url, tapped, base), expected, `${url} tapped=${tapped}`);
});

test('a tapped link in a session HTML file opens the file the browser would resolve', () => {
  const cwd = '/Users/alice/dev';
  const tap = (file: string, href: string) => {
    const base = nativeHtmlDocumentBase(file);
    const next = nativeHtmlNavigation(new URL(href, base).href, true, base);
    return next.kind === 'open' ? nativeLinkedFileLocation(next.href, file, cwd) : next.kind;
  };
  const cases: [string, string, ReturnType<typeof tap>][] = [
    ['docs/guide/page.html', 'sibling.html', { path: 'docs/guide/sibling.html' }],
    ['docs/guide/page.html', '../index.html', { path: 'docs/index.html' }],
    ['docs/guide/page.html', '../../README.md#L12', { path: 'README.md', line: 12 }],
    ['docs/guide/page.html', 'my%20notes.md?raw=1', { path: 'docs/guide/my notes.md' }],
    ['docs/guide/page.html', '../../../escape.md', 'blocked'],
    ['docs/guide/page.html', '../../../../other/x.md', 'blocked'],
    ['docs/guide/page.html', '/Users/alice/dev/abs.md', 'blocked'],
    ['docs/guide/page.html', '~/docs/notes.md', { path: '~/docs/notes.md' }],
    ['docs/guide/page.html', '#section', 'document'],
    ['page.html', 'top.md', { path: 'top.md' }],
    [
      '/Users/alice/xreview/lead/board/board.html',
      'STATUS.md',
      { path: '/Users/alice/xreview/lead/board/STATUS.md' },
    ],
    [
      '/Users/alice/xreview/lead/board/board.html',
      '../briefs/note.md',
      { path: '/Users/alice/xreview/lead/briefs/note.md' },
    ],
    [
      '/Users/alice/xreview/lead/board/board.html',
      'file:///Users/alice/xreview/lead/board/PARKED.md',
      { path: '/Users/alice/xreview/lead/board/PARKED.md' },
    ],
    [
      '~/xreview/lead/board/board.html',
      '../briefs/note.md',
      { path: '~/xreview/lead/briefs/note.md' },
    ],
    ['~/xreview/lead/board/board.html', '../../../../escape.md', 'blocked'],
    ['~/xreview/lead/board/board.html', '../../../../../other/x.md', 'blocked'],
    ['~/xreview/lead/board/board.html', '~/docs/notes.md', { path: '~/docs/notes.md' }],
    ['/Users/alice/xreview/lead/board/board.html', '/etc/hosts', { path: '/etc/hosts' }],
    ['docs/page.html', 'javascript:alert(1)', 'blocked'],
  ];
  for (const [file, href, expected] of cases)
    assert.deepEqual(tap(file, href), expected, `${file} -> ${href}`);
  // An aliased external read resolves links against the file the gateway returned.
  const read = {
    path: '/private/tmp/reports/weekly/page.html',
    externalSource: { kind: 'external' as const, label: 'tmp' },
  };
  assert.deepEqual(tap(nativeResolvedFilePath('/tmp/latest.html', read), 'summary.md'), {
    path: '/private/tmp/reports/weekly/summary.md',
  });
});

test('a tap is a top-frame click on iOS and any top-frame navigation on Android', () => {
  assert.equal(webViewTapped({ isTopFrame: true, navigationType: 'click' }, 'ios'), true);
  assert.equal(webViewTapped({ isTopFrame: true, navigationType: 'other' }, 'ios'), false);
  assert.equal(webViewTapped({ isTopFrame: false, navigationType: 'click' }, 'ios'), false);
  assert.equal(webViewTapped({ navigationType: 'other' }, 'android'), true);
  assert.equal(webViewTapped({ isTopFrame: false }, 'android'), false);
});
