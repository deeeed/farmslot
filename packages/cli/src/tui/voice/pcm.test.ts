import assert from 'node:assert/strict';
import test from 'node:test';

import { encodeWav, maxPcmBytes, measurePcm, meterBlock, pcmDurationMs, PcmMeter } from './pcm.js';
import { tone } from './voice.test-support.js';

test('encodeWav frames PCM with a 44-byte RIFF header', () => {
  const pcm = tone(100);
  const wav = encodeWav(pcm);
  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(wav.readUInt32LE(16), 16);
  assert.equal(wav.readUInt16LE(20), 1, 'PCM');
  assert.equal(wav.readUInt16LE(22), 1, 'mono');
  assert.equal(wav.readUInt32LE(24), 16_000);
  assert.equal(wav.readUInt32LE(28), 32_000, 'bytes per second');
  assert.equal(wav.readUInt16LE(32), 2, 'block align');
  assert.equal(wav.readUInt16LE(34), 16, 'bits per sample');
  assert.equal(wav.toString('ascii', 36, 40), 'data');
  assert.equal(wav.readUInt32LE(40), pcm.length);
  assert.deepEqual(wav.subarray(44), pcm);
});

test('maxPcmBytes keeps the WAV inside the upload limit and under two minutes', () => {
  for (const limit of [2_097_152, 100_001]) {
    const pcm = maxPcmBytes(limit);
    assert.ok(44 + pcm <= limit && pcm % 2 === 0, `${pcm} for ${limit}`);
  }
  assert.equal(Math.floor(pcmDurationMs(maxPcmBytes(2_097_152)) / 1_000), 65);
  assert.equal(pcmDurationMs(maxPcmBytes(25_000_000)), 120_000);
});

test('measurePcm gives the RMS and peak of a sine, full scale and silence', () => {
  const sine = measurePcm(tone(100, 0.5));
  assert.ok(Math.abs(sine.rms - 0.5 / Math.SQRT2) < 0.001, `rms ${sine.rms}`);
  assert.ok(Math.abs(sine.peak - 0.5) < 0.001, `peak ${sine.peak}`);
  const lowest = Buffer.alloc(2);
  lowest.writeInt16LE(-32_768);
  assert.deepEqual(measurePcm(lowest), { rms: 1, peak: 1 });
  assert.deepEqual(measurePcm(Buffer.alloc(3_200)), { rms: 0, peak: 0 });
  assert.deepEqual(measurePcm(Buffer.alloc(0)), { rms: 0, peak: 0 });
});

test('meterBlock spans all blocks from silence to full scale', () => {
  const block = (rms: number) => meterBlock({ rms, peak: rms });
  assert.equal(block(0), '▁');
  assert.equal(block(0.0001), '▁');
  assert.equal(block(1), '█');
  const heights = [0.001, 0.01, 0.1, 1].map((rms) => '▁▂▃▄▅▆▇█'.indexOf(block(rms)));
  assert.deepEqual(
    heights,
    [...heights].sort((a, b) => a - b),
  );
});

test('PcmMeter gives the same levels however the stream is split, also inside a sample', () => {
  const pcm = Buffer.concat([tone(300, 0.05), tone(300, 0.9)]);
  const whole = new PcmMeter();
  whole.push(pcm);
  const split = new PcmMeter();
  let updates = 0;
  for (let at = 0; at < pcm.length; at += 333)
    updates += Number(split.push(pcm.subarray(at, at + 333)));
  assert.equal(updates, 6, 'one update for every 100 ms');
  assert.equal(split.elapsedMs, 600);
  assert.equal(split.blocks, whole.blocks);
  assert.equal(split.blocks.length, 16);
});

test('PcmMeter reports flat silence after 2.5 s, and the return of a signal at once', () => {
  const meter = new PcmMeter();
  meter.push(tone(2_400, 0));
  assert.equal(meter.flat, false);
  meter.push(tone(100, 0));
  assert.equal(meter.flat, true);
  meter.push(tone(100, 0.01));
  assert.equal(meter.flat, false);
  assert.equal(meter.clipping, false);
  meter.push(tone(100, 1));
  assert.equal(meter.clipping, true);
});
