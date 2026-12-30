import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { decodeStreamFrameV2 } from '@farmslot/protocol';

import {
  buildVectors,
  type FrameVector,
} from '../../../modules/farmslot-device-video/test-vectors/build-vectors';

const FILE = path.join(
  import.meta.dirname,
  '../../../modules/farmslot-device-video/test-vectors/stream-frames.json',
);

test('the vectors the Swift and Kotlin parsers read come from the wire codec of today', () => {
  const vectors = buildVectors();
  // After a deliberate wire change: UPDATE_VECTORS=1, then run both native parser tests.
  if (process.env.UPDATE_VECTORS) writeFileSync(FILE, `${JSON.stringify(vectors, null, 2)}\n`);
  assert.deepEqual(JSON.parse(readFileSync(FILE, 'utf8')) as FrameVector[], vectors);
});

test('the TypeScript decoder agrees with every vector', () => {
  for (const { name, message, expect } of buildVectors()) {
    const bytes = Uint8Array.from(Buffer.from(message, 'hex'));
    if (expect.kind === 'ignored') assert.notEqual(bytes[0], 0xde, name);
    else if (expect.kind === 'truncated') assert.throws(() => decodeStreamFrameV2(bytes), name);
    else {
      const { payload, ...header } = decodeStreamFrameV2(bytes);
      assert.equal(Buffer.from(payload).toString('hex'), expect.payload, name);
      for (const [field, value] of Object.entries(header))
        assert.equal(value, expect[field as keyof typeof header], `${name}: ${field}`);
    }
  }
});
