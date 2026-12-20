import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';

import { bundleRunEvidence } from '../src/harness/evidence-bundle.js';
import { type EvidenceBlobs, prepareClip, prepareStill } from '../src/harness/evidence-media.js';

const fixture = JSON.parse(
  fs.readFileSync(
    new URL('../../recipe-runner/test/fixtures/visual-review-package.json', import.meta.url),
    'utf8',
  ),
) as { files: Record<string, string> };

/** A real 2x2 PNG, because the still encoder decodes it. */
function png(): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const frame = Buffer.alloc(8);
    frame.writeUInt32BE(data.length, 0);
    frame.writeUInt32BE(crc32(body), 4);
    return Buffer.concat([frame.subarray(0, 4), body, frame.subarray(4)]);
  };
  const header = Buffer.from([0, 0, 0, 2, 0, 0, 0, 2, 8, 2, 0, 0, 0]);
  const rows = Buffer.from([0, 200, 30, 30, 30, 200, 30, 0, 30, 30, 200, 250, 250, 250]);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function writeRun(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-bundle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'proof-1');
  for (const [name, body] of Object.entries(fixture.files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
  fs.writeFileSync(path.join(dir, 'stills/1.png'), png());
  // The shared fixture records no end time, and only a finished run can be bundled.
  fs.writeFileSync(
    path.join(dir, 'summary.json'),
    JSON.stringify({
      ...JSON.parse(fixture.files['summary.json']!),
      endedAt: '2026-01-01T00:00:02.000Z',
    }),
  );
  return dir;
}

const gate = {
  task: { initialAsk: 'Show the value.' },
  repo: { name: 'acme/notes', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) },
  policy: { mode: 'stills', tier: 'org' },
  producer: 'test',
  scrubber: { name: 'none', version: 1, scrub: (text: string) => ({ text }) },
} as const;

test('a run folder bundles to the same id twice, with its PNG as one WebP blob', async (t) => {
  const dir = writeRun(t);
  const first = await bundleRunEvidence(dir, gate);
  const again = await bundleRunEvidence(dir, gate);
  assert.equal(first.id, again.id);
  assert.equal(first.blobs.size, 1);
  const [still] = first.blobs.values();
  assert.equal(Buffer.from(still!).toString('latin1', 8, 12), 'WEBP');
  // Nobody judged the captures, so the bundle claims no proof.
  assert.ok(first.bundle.criteria.length);
  assert.ok(first.bundle.criteria.every((criterion) => criterion.verdict === 'missing'));
  const changed = await bundleRunEvidence(dir, {
    ...gate,
    repo: { ...gate.repo, headSha: 'c'.repeat(40) },
  });
  assert.notEqual(changed.id, first.id);
});

test('media that is no image, has left the folder or runs too long is dropped with a reason', async (t) => {
  const dir = writeRun(t);
  const blobs: EvidenceBlobs = new Map();
  const outside = path.join(path.dirname(dir), 'outside.png');
  fs.writeFileSync(outside, png());
  fs.symlinkSync(outside, path.join(dir, 'stills/link.png'));
  fs.writeFileSync(path.join(dir, 'stills/page.png'), '<svg onload="alert(1)"/>');
  // What a still must not carry on: camera or editor metadata, and more than one frame.
  const riff = (...chunks: string[]) => {
    const body = Buffer.concat([
      Buffer.from('WEBP'),
      ...chunks.map((type) => Buffer.from(`${type}\x02\0\0\0ab`, 'latin1')),
    ]);
    const size = Buffer.alloc(4);
    size.writeUInt32LE(body.length);
    return Buffer.concat([Buffer.from('RIFF'), size, body]);
  };
  fs.writeFileSync(path.join(dir, 'stills/exif.webp'), riff('VP8 ', 'EXIF'));
  fs.writeFileSync(path.join(dir, 'stills/moving.webp'), riff('VP8X', 'ANIM'));
  fs.writeFileSync(path.join(dir, 'stills/moving.gif'), 'GIF89a');
  fs.writeFileSync(path.join(dir, 'stills/plain.webp'), riff('VP8 '));
  assert.ok('sha256' in (await prepareStill(dir, 'stills/plain.webp', new Map())));
  for (const [file, why] of [
    ['stills/link.png', /no longer holds it/u],
    ['stills/gone.png', /no longer holds it/u],
    ['stills/page.png', /not a PNG or a plain WebP/u],
    ['stills/exif.webp', /not a PNG or a plain WebP/u],
    ['stills/moving.webp', /not a PNG or a plain WebP/u],
    ['stills/moving.gif', /not a PNG or a plain WebP/u],
  ] as const) {
    const media = await prepareStill(dir, file, blobs);
    assert.ok('dropped' in media, file);
    assert.match(media.dropped, why);
  }
  const clip = await prepareClip(
    dir,
    { videoPath: 'video.mp4', startMs: 0, endMs: 20_001 },
    blobs,
    { gifPreview: false },
  );
  assert.ok('dropped' in clip && /limit is 20 s/u.test(clip.dropped));
  assert.equal(blobs.size, 0);
});

test('mode off keeps every verdict and encodes no media; admit leaves out what was not selected', async (t) => {
  const dir = writeRun(t);
  const stills = await bundleRunEvidence(dir, gate);
  const off = await bundleRunEvidence(dir, { ...gate, policy: { mode: 'off', tier: 'org' } });
  assert.equal(off.blobs.size, 0);
  assert.equal(off.bundle.policy.mode, 'off');
  assert.deepEqual(
    off.bundle.criteria.map(({ id, verdict }) => [id, verdict]),
    stills.bundle.criteria.map(({ id, verdict }) => [id, verdict]),
  );
  assert.ok(
    off.bundle.criteria.some((criterion) =>
      criterion.cases.some((entry) => entry.note?.includes('evidence media is off')),
    ),
  );
  const unselected = await bundleRunEvidence(dir, { ...gate, admit: () => false });
  assert.equal(unselected.blobs.size, 0);
  assert.ok(
    unselected.bundle.criteria.some((criterion) =>
      criterion.cases.some((entry) => entry.note?.includes('not selected for publication')),
    ),
  );
  const selected = await bundleRunEvidence(dir, {
    ...gate,
    admit: (runPath) => runPath === 'stills/1.png',
  });
  assert.equal(selected.id, stills.id);
});
