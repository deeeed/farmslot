import assert from 'node:assert/strict';
import test from 'node:test';

import { nativeOriginalPrompt } from '@farmslot/protocol';
import type { NativeHistoryWindowSummary } from '@farmslot/protocol/client-cache';

import { litText } from '../../../testing/lit-text.js';

import { type OutlineOriginView, renderOutlineOrigin } from './outline-origin.js';

const HISTORY: NativeHistoryWindowSummary = {
  scopeStart: 0,
  earliestLoadedSequence: 7_049,
  totalEvents: 7_248,
  windowed: true,
  canLoadAll: true,
  loadingEarlier: false,
};
const none = () => undefined;
const markup = (view: Partial<OutlineOriginView>) =>
  litText(
    renderOutlineOrigin({
      open: false,
      copyLabel: 'Copy',
      toggle: none,
      copy: none,
      jumpToStart: none,
      loadAll: none,
      cancelLoad: none,
      retry: none,
      ...view,
    }),
  );

test('the original prompt shows before any history loads, from the snippet until it is read', () => {
  const snippet = markup({ history: HISTORY, prompt: nativeOriginalPrompt(undefined, 'Fix it') });
  assert.match(snippet, /Original prompt[\s\S]*Fix it/);
  assert.match(snippet, /outline-prompt-copy[\s\S]*outline-jump-start[\s\S]*outline-load-all/);
  const full = nativeOriginalPrompt({ text: 'Fix it\nall of it', truncated: true }, 'Fix it');
  assert.match(markup({ prompt: full, open: true }), /Fix it\nall of it[\s\S]*truncated at 16 KiB/);
  const loaded = markup({ prompt: full, history: { ...HISTORY, canLoadAll: undefined } });
  assert.match(loaded, /outline-jump-start/);
  assert.doesNotMatch(loaded, /outline-load-all/);
});

test('a full load shows its progress beside Cancel, and a failed one its reason beside Retry', () => {
  const loading = markup({
    history: {
      ...HISTORY,
      loadingEarlier: true,
      loadingEarlierProgress: { loadedEvents: 1_500, totalEvents: 7_248 },
    },
  });
  assert.match(loading, /Loading 1,500 \/ 7,248…[\s\S]*outline-cancel-load/);
  assert.doesNotMatch(loading, /outline-load-all/);
  const failed = markup({ history: { ...HISTORY, earlierError: 'node offline' } });
  assert.match(failed, /did not load: node offline[\s\S]*outline-history-retry/);
});
