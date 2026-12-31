import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createTestVoiceClips,
  flush,
  TEST_CLIP_OWNER,
  TEST_RECORDING,
} from '../voice-clips/voice-clips.fixtures';

import {
  deliverFieldClip,
  discardForgottenFieldClips,
  unnamedField,
  VOICE_FIELD_CLIP_SCOPE,
} from './voice-field-clips';
import { FieldText } from './voice-field-text';

test('a transcript fills an empty field and is added after typed text', () => {
  assert.equal(new FieldText('').add(' Use the second option. '), 'Use the second option.');
  assert.equal(new FieldText('Yes,').add('but keep the old name'), 'Yes, but keep the old name');
});

test('two transcripts that come before the owner renders are both kept', () => {
  const text = new FieldText('Typed.');
  assert.equal(text.add('One.'), 'Typed. One.');
  text.render('Typed.');
  assert.equal(text.add('Two.'), 'Typed. One. Two.');
});

test('what the user changes afterwards is what the next transcript joins', () => {
  const text = new FieldText('Typed.');
  text.add('One.');
  text.render('Typed. One.');
  text.render('');
  assert.equal(text.add('Two.'), 'Two.');
});

test('a field with a limit takes no more than it allows', () => {
  assert.equal(new FieldText('12345').add('789', 8), '12345 78');
});

const recording = (field: string) => ({
  ...TEST_RECORDING,
  owner: { ...TEST_CLIP_OWNER, scope: VOICE_FIELD_CLIP_SCOPE },
  intent: 'draft' as const,
  field,
});

test('a field shown twice takes a transcript once, and its recording is deleted', async () => {
  const { store, removed } = createTestVoiceClips();
  const id = await store.add(recording('queued:1'));
  await flush();
  const clip = store.get(id);
  assert.ok(clip);
  const inserted: string[] = [];
  const views = [1, 2].map(() => deliverFieldClip(store, clip, (text) => inserted.push(text)));
  await store.settled();
  assert.deepEqual(views, [true, false]);
  assert.deepEqual(inserted, ['from the gateway']);
  assert.deepEqual(store.getSnapshot(), []);
  assert.deepEqual(removed, [TEST_RECORDING.fileUri]);
});

test('recordings no field will ask for are deleted, others stay', async () => {
  const day = 24 * 60 * 60_000;
  let now = 0;
  const { store } = createTestVoiceClips({ now: () => now });
  await store.add({ ...recording('gate:old'), id: 'old' });
  await store.add({ ...TEST_RECORDING, id: 'old chat message' });
  now = 6 * day;
  await store.add({ ...recording('gate:recent'), id: 'recent' });
  await store.add({ ...recording(unnamedField()), id: 'unnamed' });
  await flush();
  discardForgottenFieldClips(store, 8 * day);
  assert.deepEqual(
    store.getSnapshot().map(({ id }) => id),
    ['old chat message', 'recent'],
  );
});
