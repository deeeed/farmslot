import assert from 'node:assert/strict';
import test from 'node:test';

import { hierarchyAfterRename, laneDisplayTitle } from '../src/native-session-models/lane-title.js';

const title = (laneLabel: string | undefined, name?: string) =>
  laneDisplayTitle({
    id: '0123456789abcdef',
    ...(name === undefined ? {} : { name }),
    ...(laneLabel === undefined ? {} : { hierarchy: { laneLabel } }),
  });

test('a bare numbered lane label is followed by the session name', () => {
  assert.equal(title('Lane 248', 'fix-ios-window-248'), 'Lane 248: fix-ios-window-248');
  assert.equal(title('Spike 212', 'try webrtc'), 'Spike 212: try webrtc');
  assert.equal(title(' track1 ', ' docs '), 'track1: docs');
  assert.equal(title('Lane 24', 'Lane 248: other'), 'Lane 24: Lane 248: other');
});

test('a label that describes the work stands alone', () => {
  const described = 'Lane 244: Reply to message, paste chips';
  assert.equal(title(described, 'fix-chat-reply-244'), described);
  assert.equal(title('review lane', 'worker'), 'review lane');
  assert.equal(title('Lane 248b', 'worker'), 'Lane 248b');
});

test('nothing is repeated, and a missing part leaves the other', () => {
  assert.equal(title('Lane 248', 'lane 248'), 'Lane 248');
  assert.equal(title('Lane 248', 'LANE248'), 'Lane 248');
  assert.equal(title('Lane 248', 'Lane 248: simulator window'), 'Lane 248: simulator window');
  assert.equal(title('Lane 248'), 'Lane 248');
  assert.equal(title('Lane 248', '  '), 'Lane 248');
  assert.equal(title(undefined, 'solo'), 'solo');
  assert.equal(title('  '), '01234567');
});

test('a rename keeps only the number of the lane label', () => {
  const renamed = (laneLabel?: string) =>
    hierarchyAfterRename({ parentSessionId: 'p', spawnedBy: 'lane', laneLabel });
  const place = { parentSessionId: 'p', spawnedBy: 'lane' };
  assert.deepEqual(renamed('Lane 244: Reply to message'), { ...place, laneLabel: 'Lane 244' });
  assert.deepEqual(renamed('Lane 248'), { ...place, laneLabel: 'Lane 248' });
  assert.deepEqual(renamed('review lane'), place);
  assert.deepEqual(renamed(), place);
});
