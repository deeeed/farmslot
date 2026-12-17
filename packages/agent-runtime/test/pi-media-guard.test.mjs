import assert from 'node:assert/strict';
import test from 'node:test';

import piBashTimeout from '../scripts/pi-bash-timeout.mjs';
import {
  capContextImages,
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_MAX_IMAGES,
  formatImageCapRecord,
  IMAGE_OMITTED,
  resolveProviderMediaCaps,
  VIDEO_OMITTED,
} from '../scripts/pi-media-cap.mjs';
import {
  countImageFrames,
  isImageBlock,
  isVideoBlock,
  mediaBlockBytes,
} from '../scripts/pi-media-frames.mjs';
import {
  DEFAULT_429_BASE_DELAY_MS,
  DEFAULT_429_MAX_DELAY_MS,
  DEFAULT_429_MAX_WAIT_MS,
  isModelInferenceRequest,
  isPermanentRateLimitBody,
  parseRateLimitRetryConfig,
  parseRetryAfterMs,
  RATE_LIMIT_FETCH_MARKER,
  retryTransientRateLimitFetch,
} from '../scripts/pi-rate-limit-retry.mjs';

function buildGifBytes(frameCount, { globalColorTable = true, localColorTable = false } = {}) {
  const parts = [];
  const header = Buffer.alloc(13);
  header.write('GIF89a', 0, 'ascii');
  header.writeUInt16LE(2, 6);
  header.writeUInt16LE(2, 8);
  header[10] = globalColorTable ? 0x80 : 0x00; // 2-entry GCT (6 bytes) when set.
  parts.push(header);
  if (globalColorTable) parts.push(Buffer.alloc(6));
  for (let i = 0; i < frameCount; i += 1) {
    // Graphic Control Extension (0x21 0xF9 + 4-byte sub-block + 0x00 terminator).
    parts.push(Buffer.from([0x21, 0xf9, 0x04, 0x00, 0x05, 0x00, 0x00, 0x00]));
    // Image Descriptor (0x2C + 9 bytes) + optional LCT + LZW min code size + 1 sub-block + 0x00.
    const desc = Buffer.alloc(10);
    desc[0] = 0x2c;
    desc.writeUInt16LE(2, 5);
    desc.writeUInt16LE(2, 7);
    desc[9] = localColorTable ? 0x80 : 0x00;
    parts.push(desc);
    if (localColorTable) parts.push(Buffer.alloc(6));
    parts.push(Buffer.from([0x02, 0x02, 0x4c, 0x01, 0x00]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

function pngChunk(type, data) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, 'ascii');
  return Buffer.concat([header, data, Buffer.alloc(4)]);
}

function buildPngBytes({ frames, metadataPadBytes = 0 } = {}) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunks = [sig, pngChunk('IHDR', Buffer.alloc(13))];
  if (metadataPadBytes > 0) chunks.push(pngChunk('tEXt', Buffer.alloc(metadataPadBytes, 0x41)));
  if (frames !== undefined) {
    const actl = Buffer.alloc(8);
    actl.writeUInt32BE(frames, 0);
    chunks.push(pngChunk('acTL', actl));
  }
  chunks.push(pngChunk('IDAT', Buffer.from([0x00])), pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function riffChunk(type, data) {
  const header = Buffer.alloc(8);
  header.write(type, 0, 'ascii');
  header.writeUInt32LE(data.length, 4);
  const pad = data.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0);
  return Buffer.concat([header, data, pad]);
}

function buildWebpBytes({ animated = false, frames = 1 } = {}) {
  const body = [];
  if (animated) {
    const vp8x = Buffer.alloc(10);
    vp8x[0] = 0x02; // Animation flag.
    body.push(riffChunk('VP8X', vp8x));
    body.push(riffChunk('ANIM', Buffer.alloc(6)));
    for (let i = 0; i < frames; i += 1) {
      // Odd-sized payload exercises RIFF even-byte padding.
      body.push(riffChunk('ANMF', Buffer.alloc(17)));
    }
  } else {
    body.push(riffChunk('VP8 ', Buffer.alloc(12)));
  }
  const payload = Buffer.concat(body);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(4 + payload.length, 4);
  riff.write('WEBP', 8, 'ascii');
  return Buffer.concat([riff, payload]);
}

test('countImageFrames detects exact frame counts for animated GIF, APNG, and animated WebP', () => {
  assert.equal(countImageFrames({ type: 'image', data: buildGifBytes(1).toString('base64') }), 1);
  assert.equal(
    countImageFrames({
      type: 'image',
      data: buildGifBytes(7, { globalColorTable: true, localColorTable: true }).toString('base64'),
    }),
    7,
  );
  assert.equal(countImageFrames({ type: 'image', data: buildGifBytes(15) }), 15);
  assert.equal(
    countImageFrames({
      type: 'image_url',
      image_url: { url: `data:image/gif;base64,${buildGifBytes(4).toString('base64')}` },
    }),
    4,
  );

  // Static PNG vs APNG (including acTL past the initial 8 KiB prefix).
  assert.equal(countImageFrames({ type: 'image', data: buildPngBytes().toString('base64') }), 1);
  assert.equal(
    countImageFrames({ type: 'image', data: buildPngBytes({ frames: 6 }).toString('base64') }),
    6,
  );
  assert.equal(
    countImageFrames({
      type: 'image',
      data: buildPngBytes({ frames: 9, metadataPadBytes: 10_000 }).toString('base64'),
    }),
    9,
  );

  // Static WebP vs animated WebP.
  assert.equal(
    countImageFrames({
      type: 'image',
      data: buildWebpBytes({ animated: false }).toString('base64'),
    }),
    1,
  );
  assert.equal(
    countImageFrames({
      type: 'image',
      data: buildWebpBytes({ animated: true, frames: 8 }).toString('base64'),
    }),
    8,
  );

  // Static JPEG, synthetic test strings, and truncated/malformed headers return 1 safely.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  assert.equal(countImageFrames({ type: 'image', data: jpeg.toString('base64') }), 1);
  assert.equal(countImageFrames({ type: 'image', data: 'img-0' }), 1);
  assert.equal(
    countImageFrames({ type: 'image', data: Buffer.from('GIF89a\x01\x00').toString('base64') }),
    1,
  );
  assert.equal(
    countImageFrames({
      type: 'image',
      data: Buffer.from('RIFF\x04\x00\x00\x00WEBPVP8X\x0a\x00\x00\x00\x02').toString('base64'),
    }),
    1,
  );
});

test('multi-frame animated images count every frame against perMessage and perRequest caps', () => {
  const gif5 = {
    type: 'image',
    mimeType: 'image/gif',
    data: buildGifBytes(5).toString('base64'),
  };
  const webp6 = {
    type: 'image',
    mimeType: 'image/webp',
    data: buildWebpBytes({ animated: true, frames: 6 }).toString('base64'),
  };
  const apng15 = {
    type: 'image',
    mimeType: 'image/png',
    data: buildPngBytes({ frames: 15 }).toString('base64'),
  };
  const shot = (n) => ({ type: 'image', mimeType: 'image/png', data: `shot-${n}` });

  // 4 static images (4 frames) + gif5 (5 frames) + webp6 (6 frames) = 15 frames > perRequest 12.
  const messages = [
    { role: 'user', content: [shot(0)] },
    { role: 'user', content: [shot(1)] },
    { role: 'user', content: [shot(2)] },
    { role: 'user', content: [shot(3)] },
    { role: 'user', content: [gif5] },
    { role: 'user', content: [webp6] },
  ];
  const capped = capContextImages(messages, { perRequest: 12 });
  assert.equal(capped.dropped, 4);
  assert.equal(capped.droppedFrames, 4);
  assert.equal(capped.frames, 15);
  assert.equal(capped.images, 6);
  // Remaining: gif5 (5) + webp6 (6) = 11 frames <= 12.
  assert.deepEqual(capped.messages[0].content, [{ type: 'text', text: IMAGE_OMITTED }]);
  assert.deepEqual(capped.messages[4].content, [gif5]);
  assert.deepEqual(capped.messages[5].content, [webp6]);
  assert.deepEqual(formatImageCapRecord(capped), {
    dropped: 4,
    images: 6,
    frames: 15,
    droppedFrames: 4,
  });

  // A single 15-frame APNG over perRequest=12 is dropped upfront without evicting fitting shots.
  const oversizedMultiFrame = [
    { role: 'user', content: [shot(0), shot(1)] },
    { role: 'user', content: [apng15] },
    { role: 'user', content: [shot(2)] },
  ];
  const preDropped = capContextImages(oversizedMultiFrame, { perRequest: 12 });
  assert.equal(preDropped.dropped, 1);
  assert.equal(preDropped.droppedFrames, 15);
  assert.deepEqual(preDropped.messages[0].content, [shot(0), shot(1)]);
  assert.deepEqual(preDropped.messages[1].content, [{ type: 'text', text: IMAGE_OMITTED }]);
  assert.deepEqual(preDropped.messages[2].content, [shot(2)]);

  // perMessage counts frames inside one provider message.
  const perMsg = capContextImages([{ role: 'user', content: [shot(0), shot(1), gif5] }], {
    perMessage: 6,
  });
  assert.equal(perMsg.dropped, 1);
  assert.equal(perMsg.droppedFrames, 1);
  assert.deepEqual(perMsg.messages[0].content, [
    { type: 'text', text: IMAGE_OMITTED },
    shot(1),
    gif5,
  ]);
});

test('video blocks are classified, stripped under frame caps, and bounded by maxBytes otherwise', () => {
  const videoBlock = { type: 'video', mimeType: 'video/mp4', data: 'V'.repeat(400) };
  const videoUrlBlock = {
    type: 'video_url',
    video_url: { url: `data:video/webm;base64,${'W'.repeat(400)}` },
  };
  const inputVideo = { type: 'input_video', data: 'I'.repeat(200), frames: 4 };
  const videoMimeInImage = { type: 'image', mimeType: 'video/mp4', data: 'M'.repeat(200) };
  const shot = { type: 'image', mimeType: 'image/png', data: 'S'.repeat(100) };

  assert.equal(isVideoBlock(videoBlock), true);
  assert.equal(isVideoBlock(videoUrlBlock), true);
  assert.equal(isVideoBlock(inputVideo), true);
  assert.equal(isVideoBlock(videoMimeInImage), true);
  assert.equal(isImageBlock(videoMimeInImage), false);
  assert.equal(isImageBlock(shot), true);
  assert.ok(mediaBlockBytes(videoUrlBlock) > 400);

  // Under perRequest=12, video blocks are stripped upfront without evicting fitting static shots.
  const messages = [{ role: 'user', content: [shot, videoBlock, videoUrlBlock, inputVideo] }];
  const stripped = capContextImages(messages, { perRequest: 12 });
  assert.equal(stripped.dropped, 3);
  assert.equal(stripped.droppedVideos, 3);
  assert.deepEqual(stripped.messages[0].content, [
    shot,
    { type: 'text', text: VIDEO_OMITTED },
    { type: 'text', text: VIDEO_OMITTED },
    { type: 'text', text: VIDEO_OMITTED },
  ]);
  assert.deepEqual(formatImageCapRecord(stripped), {
    dropped: 3,
    images: 4,
    frames: 7,
    droppedFrames: 6,
    droppedVideos: 3,
  });

  // Without a count cap, video blocks still count toward maxBytes and drop cleanly when over.
  const byteCapped = capContextImages([{ role: 'user', content: [videoBlock, shot] }], {
    maxBytes: 300,
  });
  assert.equal(byteCapped.dropped, 1);
  assert.equal(byteCapped.droppedVideos, 1);
  assert.deepEqual(byteCapped.messages[0].content, [{ type: 'text', text: VIDEO_OMITTED }, shot]);

  // Explicit stripVideo: false counts explicit frames on input_video against perRequest.
  const counted = capContextImages([{ role: 'user', content: [shot, inputVideo] }], {
    perRequest: 4,
    stripVideo: false,
  });
  assert.equal(counted.dropped, 1);
  assert.deepEqual(counted.messages[0].content, [
    { type: 'text', text: IMAGE_OMITTED },
    inputVideo,
  ]);
});

test('retryTransientRateLimitFetch backs off past 15s on transient 429s and recovers', async () => {
  const sleeps = [];
  const retries = [];
  let calls = 0;
  const fakeFetch = async (_url, init) => {
    calls += 1;
    assert.equal(init.method, 'POST');
    if (calls <= 3) {
      return new Response(
        JSON.stringify({
          message:
            'too much image work in flight: the image requests being answered hold 16207 of 40000 image tokens; try again in a few seconds',
          type: 'rate_limit_error',
          code: 429,
        }),
        { status: 429, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const guarded = retryTransientRateLimitFetch(fakeFetch, {
    baseDelayMs: 5_000,
    maxDelayMs: 30_000,
    maxWaitMs: 60_000,
    random: () => 1, // deterministic full delay
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    onRetry: (info) => retries.push(info),
  });
  assert.equal(guarded[RATE_LIMIT_FETCH_MARKER], true);
  assert.equal(retryTransientRateLimitFetch(guarded), guarded, 'never double-wraps');

  const response = await guarded('http://127.0.0.1:8890/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'vision-model', messages: [] }),
  });
  assert.equal(response.status, 200);
  assert.equal(calls, 4);
  // 5s + 10s + 20s = 35s > 15s total backoff.
  assert.deepEqual(sleeps, [5_000, 10_000, 20_000]);
  assert.equal(retries.length, 3);
  assert.equal(retries[2].waitedMs, 35_000);
});

test('retryTransientRateLimitFetch respects Retry-After, fails fast on permanent 429s, clones Requests, and honors AbortSignal', async () => {
  // 1. Retry-After (seconds & retry-after-ms) honored when within budget.
  const sleeps = [];
  let calls = 0;
  const retryAfterFetch = retryTransientRateLimitFetch(
    async () => {
      calls += 1;
      if (calls === 1)
        return new Response('busy', { status: 429, headers: { 'retry-after': '12' } });
      if (calls === 2)
        return new Response('busy', { status: 429, headers: { 'retry-after-ms': '7500' } });
      return new Response('ok', { status: 200 });
    },
    {
      maxWaitMs: 30_000,
      sleep: async (ms) => sleeps.push(ms),
    },
  );
  const res = await retryAfterFetch('http://router.test/v1/chat/completions', {
    method: 'POST',
    body: '{}',
  });
  assert.equal(res.status, 200);
  assert.deepEqual(sleeps, [12_000, 7_500]);

  // 2. Server Retry-After exceeding maxWaitMs fails fast without sleeping.
  let longCalls = 0;
  const longRetry = retryTransientRateLimitFetch(
    async () => {
      longCalls += 1;
      return new Response('hourly limit', { status: 429, headers: { 'retry-after': '3600' } });
    },
    { maxWaitMs: 60_000, sleep: async () => assert.fail('must not sleep past maxWaitMs') },
  );
  const longRes = await longRetry('http://router.test/v1/chat/completions', {
    method: 'POST',
    body: '{}',
  });
  assert.equal(longRes.status, 429);
  assert.equal(longCalls, 1);

  // 3. x-should-retry: false fails fast without sleeping.
  let noRetryCalls = 0;
  const noRetry = retryTransientRateLimitFetch(
    async () => {
      noRetryCalls += 1;
      return new Response('rate limited', {
        status: 429,
        headers: { 'x-should-retry': 'false' },
      });
    },
    { sleep: async () => assert.fail('must not retry when x-should-retry is false') },
  );
  assert.equal(
    (await noRetry('http://router.test/v1/chat/completions', { method: 'POST', body: '{}' }))
      .status,
    429,
  );
  assert.equal(noRetryCalls, 1);

  // 4. Permanent quota/budget/billing 429s fail fast (including Pi's terminal limit phrases).
  for (const sample of [
    '{"error":{"code":"insufficient_quota"}}',
    'out of budget',
    'Monthly usage limit reached',
    'GoUsageLimitError: limit exceeded',
    '{"code":1308,"message":"usage limit"}',
  ]) {
    assert.equal(isPermanentRateLimitBody(sample), true, `must classify "${sample}" as terminal`);
  }
  assert.equal(isPermanentRateLimitBody('too much image work in flight; try again'), false);
  let quotaCalls = 0;
  const quotaFetch = retryTransientRateLimitFetch(
    async () => {
      quotaCalls += 1;
      return new Response('Monthly usage limit reached', { status: 429 });
    },
    { sleep: async () => assert.fail('must not retry permanent quota error') },
  );
  const quotaRes = await quotaFetch('http://router.test/v1/chat/completions', {
    method: 'POST',
    body: '{}',
  });
  assert.equal(quotaRes.status, 429);
  assert.equal(quotaCalls, 1);
  assert.match(await quotaRes.text(), /Monthly usage limit reached/);

  // 5. GET requests, non-model MCP/JSON-RPC POSTs, and non-429 statuses are never retried.
  assert.equal(
    isModelInferenceRequest('http://router.test/v1/chat/completions', {
      method: 'POST',
      body: '{}',
    }),
    true,
  );
  assert.equal(
    isModelInferenceRequest('http://api.test/v1/messages', { method: 'POST', body: '{}' }),
    true,
  );
  assert.equal(
    isModelInferenceRequest('http://api.test/messages', { method: 'POST', body: '{}' }),
    true,
  );
  assert.equal(
    isModelInferenceRequest('http://api.test/codex/responses', { method: 'POST', body: '{}' }),
    true,
  );
  assert.equal(
    isModelInferenceRequest('http://mcp.test/mcp', { method: 'POST', body: '{}' }),
    false,
  );
  assert.equal(
    isModelInferenceRequest('http://mcp.test/messages?sessionId=1', { method: 'POST', body: '{}' }),
    false,
  );
  assert.equal(
    isModelInferenceRequest('http://router.test/v1/chat/completions', {
      method: 'POST',
      body: '{"jsonrpc":"2.0","method":"tools/call"}',
    }),
    false,
  );
  let nonModelCalls = 0;
  const nonModelFetch = retryTransientRateLimitFetch(
    async () => {
      nonModelCalls += 1;
      return new Response('429', { status: 429 });
    },
    { sleep: async () => assert.fail('must not retry GET or MCP tool POSTs') },
  );
  assert.equal((await nonModelFetch('http://router.test/v1/models')).status, 429);
  assert.equal(
    (await nonModelFetch('http://mcp.test/mcp', { method: 'POST', body: '{"jsonrpc":"2.0"}' }))
      .status,
    429,
  );
  assert.equal(
    (
      await nonModelFetch(
        new Request('http://mcp.test/v1/messages', {
          method: 'POST',
          body: '{"jsonrpc":"2.0","id":1,"method":"tools/call"}',
        }),
      )
    ).status,
    429,
  );
  assert.equal(nonModelCalls, 3);

  // 5b. Shared cumulative wait budget does not multiply across follow-up retries until reset/success.
  let stormCalls = 0;
  const stormSleeps = [];
  let nowMs = 1_000;
  const stormFetch = retryTransientRateLimitFetch(
    async () => {
      stormCalls += 1;
      return new Response('too much image work in flight', { status: 429 });
    },
    {
      baseDelayMs: 5_000,
      maxDelayMs: 10_000,
      maxWaitMs: 15_000,
      now: () => nowMs,
      random: () => 1,
      sleep: async (ms) => {
        stormSleeps.push(ms);
        nowMs += ms;
      },
    },
  );
  // First call uses the full 15s budget (5s + 10s = 15s, 3 attempts).
  assert.equal(
    (await stormFetch('http://router.test/v1/chat/completions', { method: 'POST', body: '{}' }))
      .status,
    429,
  );
  assert.deepEqual(stormSleeps, [5_000, 10_000]);
  assert.equal(stormCalls, 3);
  // Even after a longer gap (> maxWaitMs), the budget stays exhausted until reset() or non-429.
  nowMs += 60_000;
  assert.equal(
    (await stormFetch('http://router.test/v1/chat/completions', { method: 'POST', body: '{}' }))
      .status,
    429,
  );
  assert.deepEqual(stormSleeps, [5_000, 10_000]);
  assert.equal(stormCalls, 4);
  // Starting a fresh turn via reset() restores the budget.
  stormFetch.reset();
  assert.equal(
    (await stormFetch('http://router.test/v1/chat/completions', { method: 'POST', body: '{}' }))
      .status,
    429,
  );
  assert.deepEqual(stormSleeps, [5_000, 10_000, 5_000, 10_000]);

  // 6. Request objects are cloned so POST bodies survive retries.
  const seenBodies = [];
  const reqFetch = retryTransientRateLimitFetch(
    async (input) => {
      seenBodies.push(await input.text());
      return seenBodies.length === 1
        ? new Response('busy', { status: 429 })
        : new Response('ok', { status: 200 });
    },
    { sleep: async () => {} },
  );
  const reqRes = await reqFetch(
    new Request('http://router.test/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ hello: 'world' }),
    }),
  );
  assert.equal(reqRes.status, 200);
  assert.deepEqual(seenBodies, ['{"hello":"world"}', '{"hello":"world"}']);

  // 7. Retry-After: 0 is bounded by maxRetries and never loops forever.
  let zeroCalls = 0;
  const zeroFetch = retryTransientRateLimitFetch(
    async () => {
      zeroCalls += 1;
      return new Response('busy', { status: 429, headers: { 'retry-after': '0' } });
    },
    { maxRetries: 3, sleep: async () => {} },
  );
  assert.equal(
    (await zeroFetch('http://router.test/v1/chat/completions', { method: 'POST', body: '{}' }))
      .status,
    429,
  );
  assert.equal(zeroCalls, 4);

  // 8. AbortSignal cancels immediately during sleep.
  const controller = new AbortController();
  const abortFetch = retryTransientRateLimitFetch(
    async () => new Response('busy', { status: 429 }),
    { baseDelayMs: 60_000, maxWaitMs: 60_000 },
  );
  const pending = abortFetch('http://router.test/v1/chat/completions', {
    method: 'POST',
    body: '{}',
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(pending, { name: 'AbortError' });

  // 9. parseRetryAfterMs supports HTTP-date and invalid values cleanly.
  const now = () => Date.UTC(2026, 0, 1, 0, 0, 0);
  assert.equal(
    parseRetryAfterMs(new Headers({ 'retry-after': 'Thu, 01 Jan 2026 00:00:15 GMT' }), now),
    15_000,
  );
  assert.equal(parseRetryAfterMs(new Headers({ 'retry-after': 'not-a-date' }), now), undefined);
});

test('parseRateLimitRetryConfig and resolveProviderMediaCaps validate and resolve env settings', () => {
  assert.deepEqual(parseRateLimitRetryConfig({}), {
    maxWaitMs: DEFAULT_429_MAX_WAIT_MS,
    baseDelayMs: DEFAULT_429_BASE_DELAY_MS,
    maxDelayMs: DEFAULT_429_MAX_DELAY_MS,
  });
  assert.equal(parseRateLimitRetryConfig({ FARMSLOT_PI_429_MAX_WAIT_MS: '0' }).maxWaitMs, 0);
  for (const [key, val] of [
    ['FARMSLOT_PI_429_MAX_WAIT_MS', '-1'],
    ['FARMSLOT_PI_429_MAX_WAIT_MS', 'abc'],
    ['FARMSLOT_PI_429_BASE_DELAY_MS', '0'],
    ['FARMSLOT_PI_429_MAX_DELAY_MS', '1.5'],
  ]) {
    assert.throws(() => parseRateLimitRetryConfig({ [key]: val }), new RegExp(key));
  }

  const env = {
    FARMSLOT_PI_ROUTER_ID: 'vision-router',
    FARMSLOT_PI_ROUTER_MAX_IMAGES: '12',
    FARMSLOT_PI_ROUTER_MODEL_LIMITS: JSON.stringify({ 'small-model': { maxImages: 6 } }),
  };
  assert.deepEqual(resolveProviderMediaCaps({ provider: 'vision-router', id: 'big-model' }, env), {
    perRequest: 12,
    perMessage: undefined,
    maxBytes: DEFAULT_MAX_IMAGE_BYTES,
  });
  assert.equal(
    resolveProviderMediaCaps({ provider: 'vision-router', id: 'small-model' }, env).perRequest,
    6,
  );
  assert.equal(
    resolveProviderMediaCaps({ provider: 'router', id: 'big-model' }, env).perRequest,
    12,
  );
  // Safe stock Pi defaults apply when no model or provider limit is configured (1 MiB / 4 images).
  assert.equal(DEFAULT_MAX_IMAGE_BYTES, 1024 * 1024);
  assert.equal(DEFAULT_MAX_IMAGES, 4);
  assert.deepEqual(resolveProviderMediaCaps({ provider: 'anthropic', id: 'claude' }, {}), {
    perRequest: DEFAULT_MAX_IMAGES,
    perMessage: undefined,
    maxBytes: DEFAULT_MAX_IMAGE_BYTES,
  });
  // Global FARMSLOT_PI_MAX_IMAGES applies across all providers, tightens higher model caps, and
  // disables the default fallback when set to 0.
  assert.equal(
    resolveProviderMediaCaps(
      { provider: 'anthropic', id: 'claude' },
      { FARMSLOT_PI_MAX_IMAGES: '2' },
    ).perRequest,
    2,
  );
  assert.equal(
    resolveProviderMediaCaps(
      { provider: 'anthropic', id: 'claude', inputLimits: { images: { maxPerRequest: 20 } } },
      { FARMSLOT_PI_MAX_IMAGES: '4' },
    ).perRequest,
    4,
  );
  assert.equal(
    resolveProviderMediaCaps(
      { provider: 'anthropic', id: 'claude', inputLimits: { images: { maxPerRequest: 2 } } },
      { FARMSLOT_PI_MAX_IMAGES: '10' },
    ).perRequest,
    2,
  );
  assert.equal(
    resolveProviderMediaCaps(
      { provider: 'anthropic', id: 'claude' },
      { FARMSLOT_PI_MAX_IMAGES: '0' },
    ).perRequest,
    undefined,
  );
  assert.equal(
    resolveProviderMediaCaps(
      { provider: 'anthropic', id: 'claude', inputLimits: { images: { maxPerRequest: 20 } } },
      { FARMSLOT_PI_MAX_IMAGES: '0' },
    ).perRequest,
    20,
  );
  assert.throws(
    () =>
      resolveProviderMediaCaps(
        { provider: 'anthropic', id: 'claude' },
        { FARMSLOT_PI_MAX_IMAGES: '-1' },
      ),
    /FARMSLOT_PI_MAX_IMAGES/,
  );
  // Explicit byte-cap opt-out (0) disables maxRequestBytes enforcement too (default count cap remains unless opted out).
  assert.deepEqual(
    resolveProviderMediaCaps(
      { provider: 'anthropic', id: 'claude', inputLimits: { maxRequestBytes: 20_971_520 } },
      { FARMSLOT_PI_MAX_IMAGE_BYTES: '0' },
    ),
    { perRequest: DEFAULT_MAX_IMAGES, perMessage: undefined, maxBytes: undefined },
  );
  assert.deepEqual(
    resolveProviderMediaCaps(
      {
        provider: 'anthropic',
        id: 'claude',
        inputLimits: { imageBytes: 0, maxRequestBytes: 20_971_520 },
      },
      { FARMSLOT_PI_MAX_IMAGES: '0' },
    ),
    { perRequest: undefined, perMessage: undefined, maxBytes: undefined },
  );
  // Unknown keys (such as typos like `maximages`) fail validation identically to terminal workers.
  assert.throws(
    () =>
      resolveProviderMediaCaps(
        { provider: 'vision-router', id: 'big-model' },
        {
          FARMSLOT_PI_ROUTER_ID: 'vision-router',
          FARMSLOT_PI_ROUTER_MODEL_LIMITS: JSON.stringify({ 'big-model': { maximages: 12 } }),
        },
      ),
    /contextWindow, maxTokens, maxImages or reasoning/,
  );
});

test('native pi-bash-timeout extension enforces media caps and wraps fetch with shutdown restore', async () => {
  const savedEnv = { ...process.env };
  const savedFetch = globalThis.fetch;
  const events = new Map();
  const entries = [];
  let fetchCalls = 0;
  try {
    process.env.FARMSLOT_PI_ROUTER_ID = 'vision-router';
    process.env.FARMSLOT_PI_ROUTER_MAX_IMAGES = '4';
    process.env.FARMSLOT_PI_429_BASE_DELAY_MS = '1';
    process.env.FARMSLOT_PI_429_MAX_DELAY_MS = '2';
    process.env.FARMSLOT_PI_429_MAX_WAIT_MS = '50';
    globalThis.fetch = async () => {
      fetchCalls += 1;
      return fetchCalls === 1
        ? new Response('too much image work in flight', { status: 429 })
        : new Response('ok', { status: 200 });
    };

    piBashTimeout({
      on: (name, handler) => events.set(name, handler),
      appendEntry: (type, data) => entries.push({ type, data }),
    });

    // Context hook caps >4 frames (including multi-frame GIF + stripped video) for router models.
    const hook = events.get('context_with_system');
    assert.ok(hook, 'registers context_with_system');
    const messages = [
      { role: 'user', content: [{ type: 'image', data: 's0', mimeType: 'image/png' }] },
      { role: 'user', content: [{ type: 'image', data: 's1', mimeType: 'image/png' }] },
      { role: 'user', content: [{ type: 'image', data: 's2', mimeType: 'image/png' }] },
      { role: 'user', content: [{ type: 'video', data: 'v0', mimeType: 'video/mp4' }] },
      {
        role: 'user',
        content: [
          { type: 'image', data: buildGifBytes(3).toString('base64'), mimeType: 'image/gif' },
        ],
      },
    ];
    const trimmed = hook(
      { type: 'context_with_system', messages },
      { model: { provider: 'vision-router', id: 'vision-model' }, hasUI: true },
    );
    assert.ok(trimmed);
    // Video stripped + oldest 2 static images dropped so s2 (1) + gif (3) = 4 frames <= 4.
    assert.deepEqual(trimmed.messages[0].content, [{ type: 'text', text: IMAGE_OMITTED }]);
    assert.deepEqual(trimmed.messages[1].content, [{ type: 'text', text: IMAGE_OMITTED }]);
    assert.deepEqual(trimmed.messages[2].content, messages[2].content);
    assert.deepEqual(trimmed.messages[3].content, [{ type: 'text', text: VIDEO_OMITTED }]);
    assert.deepEqual(trimmed.messages[4].content, messages[4].content);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].type, 'farmslot-image-cap');
    assert.equal(entries[0].data.droppedVideos, 1);
    assert.equal(entries[0].data.frames, 7);

    // Fetch wrapper retries transient 429 and recovers.
    const res = await globalThis.fetch('http://router.test/v1/chat/completions', {
      method: 'POST',
      body: '{}',
    });
    assert.equal(res.status, 200);
    assert.equal(fetchCalls, 2);

    // session_shutdown restores the prior globalThis.fetch.
    events.get('session_shutdown')?.();
    assert.notEqual(globalThis.fetch[RATE_LIMIT_FETCH_MARKER], true);
  } finally {
    globalThis.fetch = savedFetch;
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  }
});

// The cap can drop an image before the model ever sees it, so the note must not claim it did.
function firstRequestOmission(images) {
  const events = new Map();
  piBashTimeout({ on: (name, handler) => events.set(name, handler), appendEntry: () => {} });
  const messages = [
    { role: 'user', content: 'review the evidence screenshots' },
    ...images.map((png, n) => ({
      role: 'toolResult',
      toolCallId: `r${n}`,
      content: [{ type: 'image', data: png.toString('base64'), mimeType: 'image/png' }],
    })),
  ];
  const { messages: sent } = events.get('context_with_system')(
    { type: 'context_with_system', messages },
    { model: { provider: 'acme', id: 'vision-model' }, hasUI: true },
  );
  assert.deepEqual(sent.slice(2), messages.slice(2));
  const text = sent[1].content[0].text;
  assert.equal(text, IMAGE_OMITTED);
  assert.doesNotMatch(text, /already (?:inspected|seen)|earlier in this conversation|previously/i);
  assert.match(text, /Do not re-read unchanged images in a loop/);
  assert.match(text, /read fewer or smaller images at once/);
}

test('first request: a batch of 5 screenshots drops the first with an honest note', () => {
  firstRequestOmission([1, 2, 3, 4, 5].map((n) => buildPngBytes({ metadataPadBytes: n })));
});

test('first request: one screenshot over the byte cap is dropped with an honest note', () => {
  firstRequestOmission([buildPngBytes({ metadataPadBytes: DEFAULT_MAX_IMAGE_BYTES })]);
});
