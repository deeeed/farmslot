import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { InteractiveVisualCard } from '@farmslot/protocol';

interface MockWebViewProps {
  testID?: string;
  source?: { html?: string };
  originWhitelist?: string[];
  javaScriptEnabled?: boolean;
  allowFileAccess?: boolean;
  allowFileAccessFromFileURLs?: boolean;
  allowUniversalAccessFromFileURLs?: boolean;
  mixedContentMode?: string;
  setSupportMultipleWindows?: boolean;
  onShouldStartLoadWithRequest?: (req: { url: string }) => boolean;
}

const capturedWebViews: MockWebViewProps[] = [];

function primitive(tag: string) {
  return ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    React.createElement(tag, { 'data-testid': testID }, children);
}

mock.module('react-native', {
  namedExports: {
    Modal: primitive('div'),
    Pressable: primitive('button'),
    ScrollView: primitive('div'),
    StyleSheet: {
      create: (styles: unknown) => styles,
    },
    Text: primitive('span'),
    TextInput: primitive('input'),
    View: primitive('div'),
  },
});

mock.module('react-native-webview', {
  namedExports: {
    WebView: (props: MockWebViewProps) => {
      capturedWebViews.push(props);
      return React.createElement('div', { 'data-testid': props.testID });
    },
  },
});

async function loadNativeVisualCard() {
  return import('./NativeVisualCard');
}

test('isAllowedVisualWebViewUrl strictly allows only about:blank and blocks all external or file navigation', async () => {
  const { isAllowedVisualWebViewUrl } = await loadNativeVisualCard();
  assert.equal(isAllowedVisualWebViewUrl('about:blank'), true);
  assert.equal(isAllowedVisualWebViewUrl('about:blank#step-2'), true);
  assert.equal(isAllowedVisualWebViewUrl('https://example.com'), false);
  assert.equal(isAllowedVisualWebViewUrl('http://127.0.0.1:7777'), false);
  assert.equal(isAllowedVisualWebViewUrl('file:///etc/passwd'), false);
  assert.equal(isAllowedVisualWebViewUrl('javascript:alert(1)'), false);
  assert.equal(isAllowedVisualWebViewUrl('data:text/html,hi'), false);
});

test('buildVisualBridgeSyncScript serializes annotate state and pins with escaped angle brackets', async () => {
  const { buildVisualBridgeSyncScript } = await loadNativeVisualCard();
  const script = buildVisualBridgeSyncScript(true, [
    { selector: '#node-1', index: 1 },
    { selector: '[data-testid="</script>"]', index: 2 },
  ]);
  assert.match(script, /setAnnotate\(true\)/);
  assert.match(script, /syncPins\(/);
  assert.match(script, /\\u003c\/script>/);
  assert.ok(script.endsWith('true;'));
});

test('NativeVisualCard renders sandboxed WebView with strict security props, CSP srcdoc, and controls', async () => {
  const { NativeVisualCard } = await loadNativeVisualCard();
  capturedWebViews.length = 0;

  const card: InteractiveVisualCard = {
    version: 1,
    kind: 'visual',
    id: 'vis-companion-1',
    title: 'Slot Dispatch Lifecycle',
    summary: 'Visual walkthrough of slot reservation and release.',
    html: '<div id="lifecycle"><svg viewBox="0 0 120 40"><rect width="120" height="40"/></svg></div>',
    height: 300,
    annotatable: true,
  };

  const markup = renderToStaticMarkup(
    React.createElement(NativeVisualCard, {
      card,
      cardKey: '11:0',
      receipt: { phase: 'submitted', summary: '2 annotations' },
      onDismiss: () => {},
    }),
  );

  assert.match(markup, /VISUAL/);
  assert.match(markup, /SENT · 2 annotations/);
  assert.match(markup, /Slot Dispatch Lifecycle/);
  assert.match(markup, /Visual walkthrough of slot reservation and release\./);
  assert.match(markup, /companion-visual-annotate-11:0/);
  assert.match(markup, /companion-visual-expand-11:0/);
  assert.match(markup, /companion-visual-webview-11:0/);
  assert.match(markup, /Dismiss/);

  // Only inline WebView is mounted while fullscreen modal is closed.
  assert.equal(capturedWebViews.length, 1);
  const wv = capturedWebViews[0]!;
  // originWhitelist is '*' so every URL reaches onShouldStartLoadWithRequest instead of leaking to Linking.openURL.
  assert.deepEqual(wv.originWhitelist, ['*']);
  assert.equal(wv.javaScriptEnabled, true);
  assert.equal(wv.allowFileAccess, false);
  assert.equal(wv.allowFileAccessFromFileURLs, false);
  assert.equal(wv.allowUniversalAccessFromFileURLs, false);
  assert.equal(wv.mixedContentMode, 'never');
  assert.equal(wv.setSupportMultipleWindows, false);
  assert.equal(wv.onShouldStartLoadWithRequest?.({ url: 'about:blank' }), true);
  assert.equal(wv.onShouldStartLoadWithRequest?.({ url: 'about:blank#anchor' }), true);
  assert.equal(wv.onShouldStartLoadWithRequest?.({ url: 'https://evil.example' }), false);
  assert.match(wv.source?.html ?? '', /default-src 'none'/);
  assert.match(wv.source?.html ?? '', /script-src 'nonce-[a-f0-9]+'/);
  assert.doesNotMatch(wv.source?.html ?? '', /script-src[^;]*unsafe-inline/i);
  assert.match(wv.source?.html ?? '', /--fs-accent:/);
  assert.match(wv.source?.html ?? '', /id="lifecycle"/);

  // Hides Annotate button when annotatable is false.
  capturedWebViews.length = 0;
  const readOnlyMarkup = renderToStaticMarkup(
    React.createElement(NativeVisualCard, {
      card: { ...card, annotatable: false },
      cardKey: '11b:0',
    }),
  );
  assert.doesNotMatch(readOnlyMarkup, /companion-visual-annotate-11b:0/);
  assert.match(readOnlyMarkup, /companion-visual-expand-11b:0/);
});

test('NativeVisualCard modalOnly and StandaloneHtmlArtifactModal open fullscreen WebView with isAllowedVisualWebViewUrl enforced', async () => {
  const { NativeVisualCard, StandaloneHtmlArtifactModal } = await loadNativeVisualCard();
  capturedWebViews.length = 0;

  const visualCard: InteractiveVisualCard = {
    version: 1,
    kind: 'visual',
    id: 'vis-direct-1',
    title: 'Direct Open Diagram',
    summary: 'Opened straight from Artifacts sheet.',
    html: '<div id="direct">Diagram</div>',
    annotatable: true,
  };

  const visualModalMarkup = renderToStaticMarkup(
    React.createElement(NativeVisualCard, {
      card: visualCard,
      cardKey: 'persisted:vis-direct-1',
      modalOnly: true,
      onJumpToMessage: () => {},
      onCloseModal: () => {},
    }),
  );
  assert.match(visualModalMarkup, /companion-visual-modal-persisted:vis-direct-1/);
  assert.match(visualModalMarkup, /companion-visual-modal-jump-persisted:vis-direct-1/);
  assert.match(visualModalMarkup, /companion-visual-modal-annotate-persisted:vis-direct-1/);
  assert.match(visualModalMarkup, /companion-visual-modal-webview-persisted:vis-direct-1/);
  assert.equal(capturedWebViews.length, 1);
  assert.equal(capturedWebViews[0]?.onShouldStartLoadWithRequest?.({ url: 'about:blank' }), true);
  assert.equal(
    capturedWebViews[0]?.onShouldStartLoadWithRequest?.({ url: 'https://evil.example' }),
    false,
  );

  // Standalone .html viewer modal uses buildStandaloneHtmlSandboxSrcDoc + strict WebView props.
  capturedWebViews.length = 0;
  const htmlModalMarkup = renderToStaticMarkup(
    React.createElement(StandaloneHtmlArtifactModal, {
      visible: true,
      artifactId: 'art-html-1',
      title: 'Eval Comparison Report',
      summary: 'Run run-99 · artifacts/report.html',
      html: '<!DOCTYPE html><html><head><base href="https://evil.example/"></head><body><h1>Eval</h1><script>window.__ok = 1;</script></body></html>',
      onClose: () => {},
    }),
  );
  assert.match(htmlModalMarkup, /companion-html-modal-art-html-1/);
  assert.match(htmlModalMarkup, /companion-html-modal-webview-art-html-1/);
  assert.match(htmlModalMarkup, /Eval Comparison Report/);
  assert.equal(capturedWebViews.length, 1);
  const htmlWv = capturedWebViews[0]!;
  assert.deepEqual(htmlWv.originWhitelist, ['*']);
  assert.equal(htmlWv.javaScriptEnabled, true);
  assert.equal(htmlWv.allowFileAccess, false);
  assert.equal(htmlWv.allowFileAccessFromFileURLs, false);
  assert.equal(htmlWv.allowUniversalAccessFromFileURLs, false);
  assert.equal(htmlWv.mixedContentMode, 'never');
  assert.equal(htmlWv.setSupportMultipleWindows, false);
  assert.equal(htmlWv.onShouldStartLoadWithRequest?.({ url: 'about:blank' }), true);
  assert.equal(htmlWv.onShouldStartLoadWithRequest?.({ url: 'https://evil.example' }), false);
  assert.equal(htmlWv.onShouldStartLoadWithRequest?.({ url: 'file:///etc/passwd' }), false);
  assert.match(htmlWv.source?.html ?? '', /default-src 'none'/);
  assert.match(htmlWv.source?.html ?? '', /connect-src 'none'/);
  assert.match(htmlWv.source?.html ?? '', /window\.__ok = 1;/);
  assert.doesNotMatch(htmlWv.source?.html ?? '', /evil\.example/i);
  assert.doesNotMatch(htmlWv.source?.html ?? '', /allow-same-origin/i);
});
