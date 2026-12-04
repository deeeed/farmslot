import assert from 'node:assert/strict';
import test from 'node:test';

import type { InteractiveVisualCard } from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

import { routeVisualBridgeMessageEvent, VisualCardViewerElement } from './visual-card-viewer.js';

function makeVisualCard(overrides: Partial<InteractiveVisualCard> = {}): InteractiveVisualCard {
  return {
    version: 1,
    kind: 'visual',
    id: 'vis-arch-1',
    title: 'Gateway Dispatch Pipeline',
    summary: 'Shows how Companion requests flow into execution slots.',
    html: '<div id="gateway"><h3>Gateway</h3><button data-testid="retry">Retry</button></div>',
    height: 320,
    annotatable: true,
    ...overrides,
  };
}

function attachMockIframes(
  el: VisualCardViewerElement,
  inlineWindow: { postMessage: (msg: unknown, target: string) => void },
  modalWindow?: { postMessage: (msg: unknown, target: string) => void },
): void {
  const inlineFrame = { contentWindow: inlineWindow };
  const modalFrame = modalWindow ? { contentWindow: modalWindow } : null;
  Object.defineProperty(el, 'shadowRoot', {
    configurable: true,
    value: {
      querySelector: (selector: string) => {
        if (selector.includes('visual-card-modal-iframe')) return modalFrame;
        if (selector.includes('visual-card-iframe')) return inlineFrame;
        return null;
      },
      querySelectorAll: () => (modalFrame ? [inlineFrame, modalFrame] : [inlineFrame]),
    },
  });
  Reflect.get(el, 'syncFrameRegistrations').call(el);
}

test('visual-card-viewer renders strictly sandboxed iframe (allow-scripts only, no allow-same-origin) with nonce CSP srcdoc', () => {
  const el = new VisualCardViewerElement();
  el.card = makeVisualCard();
  el.cardKey = 'local:s1:1:0';
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', undefined]]));

  const markup = litText(el.render());
  assert.match(markup, /Gateway Dispatch Pipeline/);
  assert.match(markup, /Shows how Companion requests flow into execution slots\./);
  assert.match(markup, /sandbox="allow-scripts"/);
  assert.match(markup, /referrerpolicy="no-referrer"/);
  assert.doesNotMatch(markup, /allow-same-origin/i);
  assert.match(markup, /height: 320px;/);
  assert.match(markup, /visual-card-annotate-toggle/);
  assert.match(markup, /visual-card-expand/);

  const srcDoc = Reflect.get(el, 'srcDoc') as string;
  assert.match(srcDoc, /default-src 'none'/);
  assert.match(srcDoc, /script-src 'nonce-[a-f0-9]+'/);
  assert.doesNotMatch(srcDoc, /script-src[^;]*unsafe-inline/i);
  assert.match(srcDoc, /--fs-accent:/);
  assert.match(srcDoc, /id="gateway"/);
});

test('routeVisualBridgeMessageEvent routes O(1) by registered iframe window, rejects foreign/mismatched frames, and clamps height', () => {
  const elA = new VisualCardViewerElement();
  elA.card = makeVisualCard({ id: 'vis-a' });
  elA.cardKey = 'local:s1:2a:0';
  Reflect.get(elA, 'willUpdate').call(elA, new Map([['card', undefined]]));

  const elB = new VisualCardViewerElement();
  elB.card = makeVisualCard({ id: 'vis-b' });
  elB.cardKey = 'local:s1:2b:0';
  Reflect.get(elB, 'willUpdate').call(elB, new Map([['card', undefined]]));

  const winA = { postMessage: () => {} };
  const winB = { postMessage: () => {} };
  const foreignWindow = { postMessage: () => {} };
  attachMockIframes(elA, winA);
  attachMockIframes(elB, winB);

  // Unregistered window is ignored completely.
  assert.equal(
    routeVisualBridgeMessageEvent({
      source: foreignWindow,
      data: { type: 'farmslot-visual:height', cardId: 'vis-a', height: 500 },
    } as unknown as MessageEvent),
    false,
  );
  assert.equal(Reflect.get(elA, 'frameHeight'), 320);

  // Mismatched cardId from winA is ignored.
  assert.equal(
    routeVisualBridgeMessageEvent({
      source: winA,
      data: { type: 'farmslot-visual:height', cardId: 'vis-b', height: 500 },
    } as unknown as MessageEvent),
    true,
  );
  assert.equal(Reflect.get(elA, 'frameHeight'), 320);
  assert.equal(Reflect.get(elB, 'frameHeight'), 320);

  // Valid message from winA updates only elA and clamps into 180..720px.
  routeVisualBridgeMessageEvent({
    source: winA,
    data: { type: 'farmslot-visual:height', cardId: 'vis-a', height: 540 },
  } as unknown as MessageEvent);
  assert.equal(Reflect.get(elA, 'frameHeight'), 540);
  assert.equal(Reflect.get(elB, 'frameHeight'), 320);

  routeVisualBridgeMessageEvent({
    source: winA,
    data: { type: 'farmslot-visual:height', cardId: 'vis-a', height: 1400 },
  } as unknown as MessageEvent);
  assert.equal(Reflect.get(elA, 'frameHeight'), 720);

  routeVisualBridgeMessageEvent({
    source: winA,
    data: { type: 'farmslot-visual:height', cardId: 'vis-a', height: 60 },
  } as unknown as MessageEvent);
  assert.equal(Reflect.get(elA, 'frameHeight'), 180);

  // Unregistering cleans up the registry.
  Reflect.get(elA, 'unregisterAllFrames').call(elA);
  Reflect.get(elB, 'unregisterAllFrames').call(elB);
  assert.equal(
    routeVisualBridgeMessageEvent({
      source: winA,
      data: { type: 'farmslot-visual:height', cardId: 'vis-a', height: 400 },
    } as unknown as MessageEvent),
    false,
  );
});

test('visual-card-viewer Lavish annotation loop preserves unsent drafts and pins added mid-send', async () => {
  const el = new VisualCardViewerElement();
  el.card = makeVisualCard();
  el.cardKey = 'local:s1:3:0';
  const sent: Array<{ replyText: string; summary: string }> = [];
  let resolveSend!: (ok: boolean) => void;
  el.onSendAnnotations = (replyText, summary) => {
    sent.push({ replyText, summary });
    return new Promise<boolean>((resolve) => {
      resolveSend = resolve;
    });
  };
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', undefined]]));

  const posted: unknown[] = [];
  const fakeWindow = { postMessage: (msg: unknown) => posted.push(msg) };
  attachMockIframes(el, fakeWindow);

  // Selection while annotateMode is OFF is ignored.
  routeVisualBridgeMessageEvent({
    source: fakeWindow,
    data: {
      type: 'farmslot-visual:select',
      cardId: 'vis-arch-1',
      selector: '#gateway',
      tagName: 'div',
      textSnippet: 'Gateway',
    },
  } as unknown as MessageEvent);
  assert.equal(Reflect.get(el, 'pendingSelection'), null);

  // Toggle annotate ON -> notifies iframe.
  Reflect.get(el, 'toggleAnnotate').call(el);
  assert.equal(Reflect.get(el, 'annotateMode'), true);
  assert.ok(
    posted.some(
      (msg) =>
        typeof msg === 'object' &&
        msg !== null &&
        (msg as { type?: string; enabled?: boolean }).type === 'farmslot-visual:set-annotate' &&
        (msg as { enabled?: boolean }).enabled === true,
    ),
  );

  // Pin annotation #1.
  routeVisualBridgeMessageEvent({
    source: fakeWindow,
    data: {
      type: 'farmslot-visual:select',
      cardId: 'vis-arch-1',
      selector: '#gateway',
      tagName: 'div',
      textSnippet: 'Gateway',
    },
  } as unknown as MessageEvent);
  Reflect.set(el, 'pendingNote', 'Split WebSocket hub from retry queue.');
  Reflect.get(el, 'pinPendingAnnotation').call(el);

  // Start drafting an unsent note in the composer BEFORE clicking Send.
  routeVisualBridgeMessageEvent({
    source: fakeWindow,
    data: {
      type: 'farmslot-visual:select',
      cardId: 'vis-arch-1',
      selector: '[data-testid="retry"]',
      tagName: 'button',
      textSnippet: 'Retry',
    },
  } as unknown as MessageEvent);
  Reflect.set(el, 'pendingNote', 'Still typing this unsent note');

  // Begin sending annotation #1.
  const sendPromise = Reflect.get(el, 'sendAnnotations').call(el);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.summary, '1 annotation');
  assert.match(sent[0]!.replyText, /Visual feedback — Gateway Dispatch Pipeline/);
  assert.match(sent[0]!.replyText, /1\. `#gateway` \(div\) — "Gateway"/);

  // Resolve the send: sent annotation #1 is removed, but the unsent composer draft is preserved!
  resolveSend(true);
  await sendPromise;

  assert.equal((Reflect.get(el, 'annotations') as unknown[]).length, 0);
  assert.deepEqual(Reflect.get(el, 'pendingSelection'), {
    selector: '[data-testid="retry"]',
    tagName: 'button',
    textSnippet: 'Retry',
  });
  assert.equal(Reflect.get(el, 'pendingNote'), 'Still typing this unsent note');
  assert.equal(Reflect.get(el, 'annotateMode'), true);

  // Now pin and send the second note with no remaining unsent work -> exits annotate mode cleanly.
  Reflect.get(el, 'pinPendingAnnotation').call(el);
  const sendSecond = Reflect.get(el, 'sendAnnotations').call(el);
  resolveSend(true);
  await sendSecond;
  assert.equal(sent.length, 2);
  assert.match(sent[1]!.replyText, /Still typing this unsent note/);
  assert.equal(Reflect.get(el, 'annotateMode'), false);
  Reflect.get(el, 'unregisterAllFrames').call(el);
});

test('visual-card-viewer hides Annotate toggle when annotatable is false and opens/closes fullscreen modal', () => {
  const el = new VisualCardViewerElement();
  el.card = makeVisualCard({ annotatable: false });
  el.cardKey = 'local:s1:4:0';
  Reflect.get(el, 'willUpdate').call(el, new Map([['card', undefined]]));

  const markup = litText(el.render());
  assert.doesNotMatch(markup, /visual-card-annotate-toggle/);
  assert.match(markup, /visual-card-expand/);

  let focusedBack = false;
  Reflect.get(el, 'openExpanded').call(el, {
    focus: () => {
      focusedBack = true;
    },
  });
  const modalMarkup = litText(el.render());
  assert.match(modalMarkup, /visual-card-modal/);
  assert.match(modalMarkup, /visual-card-modal-iframe/);
  assert.doesNotMatch(modalMarkup, /allow-same-origin/i);

  Reflect.get(el, 'closeExpanded').call(el);
  assert.equal(focusedBack, true);
  assert.doesNotMatch(litText(el.render()), /visual-card-modal-iframe/);
});

test('visual-card-viewer modalOnly opens directly into fullscreen modal with Jump to message and sandbox="allow-scripts"', () => {
  const el = new VisualCardViewerElement();
  let closed = 0;
  let jumped = 0;
  el.modalOnly = true;
  el.card = makeVisualCard({ annotatable: true });
  el.cardKey = 'persisted:vis-1';
  el.onCloseModal = () => {
    closed += 1;
  };
  el.onJumpToMessage = () => {
    jumped += 1;
  };
  Reflect.get(el, 'willUpdate').call(
    el,
    new Map([
      ['card', undefined],
      ['modalOnly', false],
    ]),
  );

  const markup = litText(el.render());
  assert.match(markup, /visual-card-modal/);
  assert.match(markup, /visual-card-modal-iframe/);
  assert.match(markup, /visual-card-modal-annotate/);
  assert.match(markup, /visual-card-modal-jump/);
  assert.match(markup, /sandbox="allow-scripts"/);
  assert.doesNotMatch(markup, /allow-same-origin/i);
  assert.doesNotMatch(markup, /visual-card-expand/);

  el.onJumpToMessage?.();
  assert.equal(jumped, 1);

  Reflect.get(el, 'closeExpanded').call(el);
  assert.equal(closed, 1);
});
