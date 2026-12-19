import assert from 'node:assert/strict';
import { test } from 'node:test';

import { pageBackAction } from './page-back.js';

function source(length: number, navigation?: { canGoBack: boolean }) {
  const calls: string[] = [];
  return {
    calls,
    history: { length, back: () => void calls.push('history') },
    ...(navigation
      ? { navigation: { ...navigation, back: () => void calls.push('navigation') } }
      : {}),
  };
}

test('Back uses the page entries, which frames inside the page do not add to', () => {
  const page = source(5, { canGoBack: true });
  pageBackAction(page)?.();
  assert.deepEqual(page.calls, ['navigation']);
  // Frame navigations grew the joint history, yet this page has nowhere to go back to.
  assert.equal(pageBackAction(source(5, { canGoBack: false })), undefined);
});

test('without the Navigation API, Back falls back to browser history when there is any', () => {
  const page = source(2);
  pageBackAction(page)?.();
  assert.deepEqual(page.calls, ['history']);
  assert.equal(pageBackAction(source(1)), undefined);
});
