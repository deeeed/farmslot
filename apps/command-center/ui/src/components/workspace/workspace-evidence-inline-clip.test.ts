import assert from 'node:assert/strict';
import test from 'node:test';

import type { EvidenceReviewClip } from '@farmslot/adapter-sdk/evidence';

import { confineInlineClipVideo } from './workspace-evidence-inline-clip.js';

const clip: EvidenceReviewClip = {
  videoPath: 'proof.mp4',
  videoDigest: 'digest',
  traceIndex: 0,
  startMs: 41_200,
  momentMs: 44_000,
  endMs: 48_000,
  caption: 'Toast shows',
};

function fakeVideo(currentTime: number, duration = 60) {
  const video = { currentTime, duration, paused: false, pauses: 0, pause() {} };
  video.pause = () => {
    video.paused = true;
    video.pauses += 1;
  };
  return video;
}

function confine(video: ReturnType<typeof fakeVideo>) {
  confineInlineClipVideo(video, clip);
}

test('confineInlineClipVideo pulls a position before the clip to its start and keeps playing', () => {
  const video = fakeVideo(3);
  confine(video);
  assert.equal(video.currentTime, 41.2);
  assert.equal(video.pauses, 0);
});

test('confineInlineClipVideo pauses at the clip end and re-cues the start', () => {
  const video = fakeVideo(48.05);
  confine(video);
  assert.equal(video.currentTime, 41.2);
  assert.equal(video.pauses, 1);
});

test('confineInlineClipVideo leaves positions inside the window alone', () => {
  const video = fakeVideo(45);
  confine(video);
  assert.equal(video.currentTime, 45);
  assert.equal(video.pauses, 0);
});

test('confineInlineClipVideo clamps the window to a shorter recording', () => {
  const video = fakeVideo(42.5, 42.5);
  confine(video);
  assert.equal(video.currentTime, 41.2);
  assert.equal(video.pauses, 1);
});
