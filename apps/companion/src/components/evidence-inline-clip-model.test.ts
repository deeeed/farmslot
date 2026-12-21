import assert from 'node:assert/strict';
import test from 'node:test';

import {
  inlineClipKey,
  inlineMediaKey,
  pairVideoSide,
  reduceActiveInlineClip,
} from './evidence-inline-clip-model';

test('activating a card hands the single decoder to it', () => {
  const first = reduceActiveInlineClip(null, { type: 'activate', key: inlineClipKey('AC-1') });
  assert.equal(first, 'clip:AC-1');
  const second = reduceActiveInlineClip(first, { type: 'activate', key: inlineClipKey('AC-5') });
  assert.equal(second, 'clip:AC-5');
});

test('scrolling through many cards keeps at most one active key', () => {
  let active: string | null = null;
  const seen = new Set<string>();
  for (let index = 1; index <= 8; index += 1) {
    active = reduceActiveInlineClip(active, {
      type: 'activate',
      key: inlineClipKey(`AC-${index}`),
    });
    seen.add(active!);
  }
  assert.equal(active, 'clip:AC-8');
  assert.equal(seen.size, 8);
});

test('focusing a clip-backed AC cues it; focusing one without a clip keeps the current player', () => {
  assert.equal(
    reduceActiveInlineClip('clip:AC-1', { type: 'focus', key: inlineClipKey('AC-2') }),
    'clip:AC-2',
  );
  assert.equal(reduceActiveInlineClip('clip:AC-1', { type: 'focus', key: null }), 'clip:AC-1');
  assert.equal(reduceActiveInlineClip(null, { type: 'focus', key: null }), null);
});

test('releasing frees only the active slot', () => {
  assert.equal(reduceActiveInlineClip('clip:AC-1', { type: 'release', key: 'clip:AC-1' }), null);
  assert.equal(
    reduceActiveInlineClip('clip:AC-1', { type: 'release', key: 'clip:AC-2' }),
    'clip:AC-1',
  );
});

test('opening fullscreen from any card frees the decoder another card holds', () => {
  assert.equal(reduceActiveInlineClip('clip:AC-1', { type: 'clear' }), null);
  assert.equal(reduceActiveInlineClip(null, { type: 'clear' }), null);
});

test('captured Before/After videos share the same single decoder slot', () => {
  const media = reduceActiveInlineClip('clip:AC-1', {
    type: 'activate',
    key: inlineMediaKey('AC-1', 'before'),
  });
  assert.equal(media, 'media:AC-1:before');
  assert.notEqual(inlineMediaKey('AC-1', 'before'), inlineMediaKey('AC-1', 'after'));
});

test('pairVideoSide maps the active key to one side of that AC only', () => {
  assert.equal(pairVideoSide(inlineMediaKey('AC-1', 'before'), 'AC-1'), 'before');
  assert.equal(pairVideoSide(inlineMediaKey('AC-1', 'after'), 'AC-1'), 'after');
  assert.equal(pairVideoSide(inlineMediaKey('AC-1', 'after'), 'AC-2'), null);
  assert.equal(pairVideoSide(inlineClipKey('AC-1'), 'AC-1'), null);
  assert.equal(pairVideoSide(null, 'AC-1'), null);
});
