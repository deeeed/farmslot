import assert from 'node:assert/strict';
import test from 'node:test';

import { nextVoiceClipToDeliver } from '../voice-clips/voice-clip';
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
import { FieldViews } from './voice-field-views';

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

test('two dictations join a field in the order they were spoken', async () => {
  const { store } = createTestVoiceClips();
  await store.add({ ...recording('gate:1'), id: 'first' });
  await store.add({ ...recording('gate:1'), id: 'second' });
  await flush();
  const [first, second] = store.getSnapshot();
  assert.ok(first && second);
  assert.equal(nextVoiceClipToDeliver([{ ...first, stage: 'uploading' }, second]), undefined);
  assert.equal(nextVoiceClipToDeliver([first, second])?.id, 'first');
});

test('only recordings of forms that dropped their text are deleted', async () => {
  const { store } = createTestVoiceClips();
  await store.add({ ...recording('gate:open'), id: 'gate' });
  await store.add({ ...TEST_RECORDING, id: 'chat message' });
  await store.add({ ...recording(unnamedField()), id: 'unnamed' });
  await flush();
  discardForgottenFieldClips(store);
  assert.deepEqual(
    store.getSnapshot().map(({ id }) => id),
    ['gate', 'chat message'],
  );
});

const ownedBy = (principalId: string) => ({
  ...TEST_CLIP_OWNER,
  scope: VOICE_FIELD_CLIP_SCOPE,
  principalId,
});

test('a dropped draft takes along only the recordings of its own field and person', async () => {
  const { store, removed } = createTestVoiceClips();
  const spoken = (id: string, principalId: string, field = 'note:skip:AC1') =>
    store.add({ ...recording(field), owner: ownedBy(principalId), id, fileUri: `${id}.wav` });
  await spoken('a', 'account-a');
  await spoken('b', 'account-b');
  await spoken('b elsewhere', 'account-b', 'note:skip:AC2');
  await flush();
  store.forgetField({ ...ownedBy('account-b'), gatewayKey: 'other-gateway' }, 'note:skip:AC1');
  assert.equal(store.getSnapshot().length, 3);
  store.forgetField(ownedBy('account-b'), 'note:skip:AC1');
  await store.settled();
  assert.deepEqual(
    store.getSnapshot().map(({ id }) => id),
    ['a', 'b elsewhere'],
  );
  assert.deepEqual(removed, ['b.wav']);
});

test('a recording that stops slowly is still deleted with the draft it was for', async () => {
  let now = 20_000;
  const { store, saved, removed } = createTestVoiceClips({ now: () => now });
  const skip = recording('note:skip:AC1');
  const claim = (id: string, owner = skip.owner) => store.claim({ ...skip, owner, id });
  await claim('old note');
  await claim('of account a', ownedBy('account-a'));
  // Undo, while the native recorder is still closing a 600 ms recording.
  now = 20_900;
  store.forgetField(skip.owner, 'note:skip:AC1');
  now = 21_300;
  await claim('new note');
  now = 21_800;
  await store.add({ ...skip, id: 'old note', durationMs: 600, fileUri: 'old.wav' });
  await store.add({ ...skip, id: 'new note', durationMs: 400, fileUri: 'new.wav' });
  await store.add({ ...skip, owner: ownedBy('account-a'), id: 'of account a' });
  await flush();
  await store.settled();
  assert.deepEqual(
    store.getSnapshot().map(({ id }) => id),
    ['new note', 'of account a'],
  );
  assert.deepEqual(removed, ['old.wav']);
  assert.equal(saved.has('old note'), false);
});

test('of two inputs for one field, the one shown or used last takes the text', () => {
  const views = new FieldViews();
  const inline = {};
  const report = {};
  views.show('judgment:AC1', inline);
  views.show('judgment:AC1', report);
  assert.equal(views.current('judgment:AC1'), report);
  views.show('judgment:AC1', inline);
  assert.equal(views.current('judgment:AC1'), inline);
  views.hide('judgment:AC1', inline);
  assert.equal(views.current('judgment:AC1'), report);
  views.hide('judgment:AC1', report);
  assert.equal(views.current('judgment:AC1'), undefined);
});
