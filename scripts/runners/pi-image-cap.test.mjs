import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  assertPiLimitSettings,
  piModelImageCaps,
  PiProviderConfigurationError,
  piSdkModels,
  resolvePiProviderCatalog,
} from './pi-farmslot-providers.mjs';
import {
  capContextImages,
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_MAX_IMAGES,
  IMAGE_OMITTED,
  imageBlockBytes,
} from './pi-image-cap.mjs';

// Run 6d33468d (localsparks/GLM-5.3-Flash-s1234): Sparks vLLM refused the request with
// "at most 50 images (--vision-max-images); it has 51". Pi records image caps in the model
// catalog (inputLimits.images) but does not trim history against them.
const image = (n) => ({ type: 'image', data: `img-${n}`, mimeType: 'image/png' });
const text = (value) => ({ type: 'text', text: value });

function screenshots(count, from = 0) {
  return Array.from({ length: count }, (_, n) => ({
    role: 'toolResult',
    toolCallId: `t${from + n}`,
    toolName: 'read',
    content: [text(`shot ${from + n}`), image(from + n)],
  }));
}

// Tool results separated by assistant turns, as a worker taking one screenshot per turn sends them.
function turns(count) {
  return screenshots(count).flatMap((result) => [
    { role: 'assistant', content: [{ type: 'toolCall', id: result.toolCallId, name: 'read' }] },
    result,
  ]);
}

const images = (messages) =>
  messages.flatMap((message) =>
    Array.isArray(message.content)
      ? message.content.filter((block) => block.type === 'image').map((block) => block.data)
      : [],
  );

test('over the per-request cap, the oldest images go in batches of a fifth of the cap', () => {
  const messages = [{ role: 'user', content: 'fix it' }, ...turns(51)];
  const capped = capContextImages(messages, { perRequest: 50 });
  // 51 images over a cap of 50: one batch of 10 goes, the newest 41 stay.
  assert.equal(capped.dropped, 10);
  assert.equal(capped.images, 51);
  assert.deepEqual(images(capped.messages), images(messages).slice(10));
  // The dropped image leaves a note in its place; the rest of the message is unchanged.
  assert.deepEqual(capped.messages[2].content, [text('shot 0'), text(IMAGE_OMITTED)]);
  // The input is not modified.
  assert.equal(images(messages).length, 51);
  // More images up to the next batch drop the same ones, so the request prefix stays the same.
  const grown = capContextImages([...messages, ...screenshots(9, 51)], { perRequest: 50 });
  assert.deepEqual(grown.messages.slice(0, messages.length), capped.messages);
  assert.equal(
    capContextImages([...messages, ...screenshots(10, 51)], { perRequest: 50 }).dropped,
    20,
  );
});

test('consecutive tool results share one per-message count, as Pi sends them', () => {
  const messages = [
    ...screenshots(3),
    { role: 'assistant', content: [text('next')] },
    ...screenshots(2, 3),
  ];
  const capped = capContextImages(messages, { perMessage: 2 });
  // The first three results form one provider message: its oldest image goes. The last two fit.
  assert.equal(capped.dropped, 1);
  assert.deepEqual(images(capped.messages), ['img-1', 'img-2', 'img-3', 'img-4']);
});

test('a system message or an excluded bash run among tool results does not split them', () => {
  const messages = [
    ...screenshots(2),
    { role: 'system', content: '', sections: { preamble: 'prompt' } },
    { role: 'bashExecution', command: 'ls', output: '', excludeFromContext: true },
    ...screenshots(1, 2),
  ];
  // Pi sends the three results as one provider message: over two, the oldest image goes.
  const capped = capContextImages(messages, { perMessage: 2 });
  assert.equal(capped.dropped, 1);
  assert.deepEqual(images(capped.messages), ['img-1', 'img-2']);
  // A bash run that is sent becomes a user message between them.
  const sent = messages.map((message) =>
    message.role === 'bashExecution' ? { ...message, excludeFromContext: false } : message,
  );
  assert.equal(capContextImages(sent, { perMessage: 2 }), undefined);
});

test('a user or custom message counts its own images, before the request cap applies', () => {
  const messages = [
    { role: 'user', content: [text('compare'), image('a'), image('b'), image('c')] },
    { role: 'custom', customType: 'note', display: true, content: [image('d')] },
  ];
  const capped = capContextImages(messages, { perMessage: 2, perRequest: 2 });
  assert.equal(capped.dropped, 2);
  assert.deepEqual(images(capped.messages), ['img-c', 'img-d']);
});

test('no cap, or a request within the cap, leaves the context alone', () => {
  const messages = screenshots(3);
  assert.equal(capContextImages(messages, {}), undefined);
  assert.equal(capContextImages(messages, { maxBytes: 0 }), undefined);
  assert.equal(
    capContextImages(messages, { perRequest: 3, perMessage: 3, maxBytes: 1024 }),
    undefined,
  );
});

const sizedImage = (id, bytes) => ({
  type: 'image',
  data: `${id}:`.padEnd(bytes, 'x'),
  mimeType: 'image/png',
});

const sizedTurn = (id, bytes) => [
  { role: 'assistant', content: [{ type: 'toolCall', id: `t-${id}`, name: 'read' }] },
  {
    role: 'toolResult',
    toolCallId: `t-${id}`,
    toolName: 'read',
    content: [text(`shot ${id}`), sizedImage(id, bytes)],
  },
];

const totalImageBytes = (messages) =>
  messages.reduce(
    (sum, message) =>
      sum +
      (Array.isArray(message.content)
        ? message.content
            .filter((block) => block.type === 'image')
            .reduce((acc, block) => acc + imageBlockBytes(block), 0)
        : 0),
    0,
  );

test('under count cap but over maxBytes drops oldest images in cache-friendly 20% batches', () => {
  // 7 images x 150 B = 1050 B, under perRequest=50 but over maxBytes=1000 (20% batch = 200 B).
  const messages = [
    { role: 'user', content: 'review evidence' },
    ...Array.from({ length: 7 }, (_, n) => sizedTurn(n, 150)).flat(),
  ];
  const capped = capContextImages(messages, { perRequest: 50, maxBytes: 1000 });
  assert.equal(capped.dropped, 2);
  assert.equal(capped.images, 7);
  assert.equal(capped.droppedBytes, 300);
  assert.equal(capped.bytes, 1050);
  assert.equal(totalImageBytes(capped.messages), 750);
  assert.ok(totalImageBytes(capped.messages) <= 800, 'evicts down to <= 80% of maxBytes');
  assert.deepEqual(
    images(capped.messages).map((data) => data.slice(0, 2)),
    ['2:', '3:', '4:', '5:', '6:'],
  );
  // Input is unchanged and dropped block is replaced by the standard note.
  assert.equal(images(messages).length, 7);
  assert.deepEqual(capped.messages[2].content, [text('shot 0'), text(IMAGE_OMITTED)]);
  // Adding another 150 B image stays in the same 200 B batch window: prefix stays identical.
  const grown = capContextImages([...messages, ...sizedTurn(7, 150)], {
    perRequest: 50,
    maxBytes: 1000,
  });
  assert.equal(grown.dropped, 2);
  assert.deepEqual(grown.messages.slice(0, messages.length), capped.messages);
  assert.equal(totalImageBytes(grown.messages), 900);
  // Crossing into the next 200 B window advances the batch by another 200 B.
  const nextBatch = capContextImages([...messages, ...sizedTurn(7, 150), ...sizedTurn(8, 100)], {
    perRequest: 50,
    maxBytes: 1000,
  });
  assert.equal(nextBatch.dropped, 3);
  assert.equal(totalImageBytes(nextBatch.messages), 850);
});

test('maxBytes counts Anthropic source.data and Uint8Array image payloads', () => {
  const messages = [
    {
      role: 'user',
      content: [
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'a'.repeat(60) },
        },
      ],
    },
    {
      role: 'user',
      content: [{ type: 'image', data: new Uint8Array(60), mimeType: 'image/png' }],
    },
  ];
  const capped = capContextImages(messages, { maxBytes: 100 });
  assert.equal(capped.dropped, 1);
  assert.equal(capped.droppedBytes, 60);
  assert.equal(capped.bytes, 120);
  assert.equal(totalImageBytes(capped.messages), 60);
});

test('perMessage, perRequest, and maxBytes compose in order on remaining images', () => {
  // First provider message has 3 images (perMessage=2 drops img 0), plus 3 more turns -> 5 kept
  // after perMessage. perRequest=4 drops 1 more (img 1, batch=max(1, floor(4/5))=1), leaving 4
  // images of 300 B (1200 B). maxBytes=1000 then drops img 2 (300 B >= 200 B batch), leaving 900 B.
  const messages = [
    {
      role: 'user',
      content: [sizedImage(0, 300), sizedImage(1, 300), sizedImage(2, 300)],
    },
    ...sizedTurn(3, 300),
    ...sizedTurn(4, 300),
    ...sizedTurn(5, 300),
  ];
  const capped = capContextImages(messages, { perMessage: 2, perRequest: 4, maxBytes: 1000 });
  assert.equal(capped.dropped, 3);
  assert.equal(capped.images, 6);
  assert.equal(totalImageBytes(capped.messages), 900);
  assert.deepEqual(
    images(capped.messages).map((data) => data.slice(0, 2)),
    ['3:', '4:', '5:'],
  );
  // If perMessage + perRequest already bring bytes under maxBytes, no extra drop occurs.
  const countOnly = capContextImages(messages, { perMessage: 2, perRequest: 4, maxBytes: 1200 });
  assert.equal(countOnly.dropped, 2);
  assert.equal(totalImageBytes(countOnly.messages), 1200);
});

test('a single image larger than maxBytes is dropped cleanly without infinite loops', () => {
  const onlyOversized = [{ role: 'user', content: [text('big'), sizedImage('huge', 2000)] }];
  const capped = capContextImages(onlyOversized, { maxBytes: 1000 });
  assert.equal(capped.dropped, 1);
  assert.equal(capped.droppedBytes, 2000);
  assert.equal(totalImageBytes(capped.messages), 0);
  assert.deepEqual(capped.messages[0].content, [text('big'), text(IMAGE_OMITTED)]);

  // An oversized image alongside fitting images drops only the unsendable image.
  const mixed = [...sizedTurn('ok-1', 200), ...sizedTurn('huge', 2000), ...sizedTurn('ok-2', 200)];
  const mixedCapped = capContextImages(mixed, { maxBytes: 1000 });
  assert.equal(mixedCapped.dropped, 1);
  assert.deepEqual(
    images(mixedCapped.messages).map((data) => data.slice(0, 4)),
    ['ok-1', 'ok-2'],
  );

  // Oversized images are excluded before count limits so they do not evict fitting images.
  const sameMessage = [
    { role: 'user', content: [sizedImage('ok', 200), sizedImage('huge', 2000)] },
  ];
  const sameMsgCapped = capContextImages(sameMessage, { perMessage: 1, maxBytes: 1000 });
  assert.equal(sameMsgCapped.dropped, 1);
  assert.deepEqual(
    images(sameMsgCapped.messages).map((data) => data.slice(0, 2)),
    ['ok'],
  );
  const acrossTurns = [...sizedTurn('ok', 200), ...sizedTurn('huge', 2000)];
  const acrossTurnsCapped = capContextImages(acrossTurns, { perRequest: 1, maxBytes: 1000 });
  assert.equal(acrossTurnsCapped.dropped, 1);
  assert.deepEqual(
    images(acrossTurnsCapped.messages).map((data) => data.slice(0, 2)),
    ['ok'],
  );

  // The single newest fitting image is preserved even when dropping older ones is below the 20% batch,
  // and appending another small image within the same batch keeps the prior cutoff intact.
  const keepNewest = [...sizedTurn('old', 50), ...sizedTurn('newest', 960)];
  const newestCapped = capContextImages(keepNewest, { maxBytes: 1000 });
  assert.equal(newestCapped.dropped, 1);
  assert.deepEqual(
    images(newestCapped.messages).map((data) => data.slice(0, 6)),
    ['newest'],
  );
  const appendedSmall = capContextImages([...keepNewest, ...sizedTurn('tiny', 10)], {
    maxBytes: 1000,
  });
  assert.equal(appendedSmall.dropped, 1);
  assert.deepEqual(
    images(appendedSmall.messages).map((data) => data.slice(0, 4)),
    ['newe', 'tiny'],
  );
});

test('maxRequestBytes reserves room for non-image text and JSON framing overhead', () => {
  // 2 x 500 B images = 1000 B <= 2200 B maxRequestBytes, but 600 B text + framing leaves ~750 B.
  const messages = [
    { role: 'user', content: 'x'.repeat(600) },
    ...sizedTurn('first', 500),
    ...sizedTurn('second', 500),
  ];
  const capped = capContextImages(messages, { maxBytes: 10_000, maxRequestBytes: 2200 });
  assert.equal(capped.dropped, 1);
  assert.deepEqual(
    images(capped.messages).map((data) => data.slice(0, 6)),
    ['second'],
  );
  // Explicit maxBytes: 0 disables byte capping even when maxRequestBytes is declared.
  assert.equal(capContextImages(messages, { maxBytes: 0, maxRequestBytes: 2200 }), undefined);
});

test("a model's declared cap comes first; the pool fills a missing per-request cap", () => {
  const env = {
    FARMSLOT_PI_ROUTER_ID: 'localsparks',
    FARMSLOT_PI_ROUTER_MAX_IMAGES: '50',
    FARMSLOT_PI_ROUTER_MODEL_LIMITS: JSON.stringify({ 'GLM-5.3-Flash-s12': { maxImages: 20 } }),
  };
  const caps = (model) => piModelImageCaps(model, env);
  const sparks = { provider: 'localsparks', id: 'GLM-5.3-Flash-s1234' };
  // A static-only model, or one whose source discovery failed, declares nothing.
  assert.deepEqual(caps(sparks), {
    perRequest: 50,
    perMessage: undefined,
    maxBytes: DEFAULT_MAX_IMAGE_BYTES,
  });
  assert.equal(caps({ ...sparks, id: 'GLM-5.3-Flash-s12' }).perRequest, 20);
  assert.equal(caps({ ...sparks, inputLimits: { images: { maxPerRequest: 8 } } }).perRequest, 8);
  // A static entry that declares only resize or a per-message cap keeps the pool's request cap.
  assert.equal(
    caps({ ...sparks, inputLimits: { images: { resize: { maxWidth: 1568 } } } }).perRequest,
    50,
  );
  assert.deepEqual(caps({ ...sparks, inputLimits: { images: { maxPerMessage: 20 } } }), {
    perRequest: 50,
    perMessage: 20,
    maxBytes: DEFAULT_MAX_IMAGE_BYTES,
  });
  // The router alias takes the same settings as the source it names.
  assert.equal(caps({ ...sparks, provider: 'router' }).perRequest, 50);
  // Another provider takes nothing from the router count settings, but gets safe defaults (4 images / 1 MiB).
  assert.deepEqual(caps({ provider: 'anthropic', id: 'claude' }), {
    perRequest: DEFAULT_MAX_IMAGES,
    perMessage: undefined,
    maxBytes: DEFAULT_MAX_IMAGE_BYTES,
  });
  assert.deepEqual(piModelImageCaps(undefined, env), {
    perRequest: DEFAULT_MAX_IMAGES,
    perMessage: undefined,
    maxBytes: DEFAULT_MAX_IMAGE_BYTES,
  });
  // FARMSLOT_PI_MAX_IMAGES=0 disables the default image-count cap when no model/provider limit is set.
  assert.equal(
    piModelImageCaps({ provider: 'anthropic', id: 'claude' }, { FARMSLOT_PI_MAX_IMAGES: '0' })
      .perRequest,
    undefined,
  );
  // Model inputLimits.imageBytes and FARMSLOT_PI_MAX_IMAGE_BYTES override or disable the byte cap.
  assert.equal(
    piModelImageCaps(
      { provider: 'anthropic', id: 'claude', inputLimits: { imageBytes: 4_000_000 } },
      {},
    ).maxBytes,
    4_000_000,
  );
  assert.equal(
    piModelImageCaps({ provider: 'anthropic', id: 'claude', inputLimits: { imageBytes: 0 } }, {})
      .maxBytes,
    undefined,
  );
  assert.equal(
    piModelImageCaps(
      { provider: 'anthropic', id: 'claude', inputLimits: { imageBytes: 4_000_000 } },
      { FARMSLOT_PI_MAX_IMAGE_BYTES: '8000000' },
    ).maxBytes,
    8_000_000,
  );
  assert.equal(
    piModelImageCaps(
      { provider: 'anthropic', id: 'claude', inputLimits: { imageBytes: 4_000_000 } },
      { FARMSLOT_PI_MAX_IMAGE_BYTES: '0' },
    ).maxBytes,
    undefined,
  );
  for (const bad of ['many', '-1', '', '1.5']) {
    assert.throws(
      () => assertPiLimitSettings({ FARMSLOT_PI_MAX_IMAGE_BYTES: bad }),
      PiProviderConfigurationError,
    );
  }
  for (const badModelBytes of ['700000', -1, 1.5, Number.NaN]) {
    assert.throws(
      () =>
        piModelImageCaps(
          { provider: 'anthropic', id: 'claude', inputLimits: { imageBytes: badModelBytes } },
          {},
        ),
      PiProviderConfigurationError,
    );
  }
  assert.equal(
    piModelImageCaps(
      { provider: 'anthropic', id: 'claude', inputLimits: { maxRequestBytes: 20_971_520 } },
      {},
    ).maxRequestBytes,
    20_971_520,
  );
});

const modelsFetch = (id) => async () =>
  new Response(JSON.stringify({ data: [{ id }] }), {
    headers: { 'content-type': 'application/json' },
  });

test('a source max-images setting, or a model limit, caps its discovered models', async () => {
  const router = { FARMSLOT_PI_OLLAMA: '0', FARMSLOT_PI_ROUTER_URL: 'http://router.test' };
  const [provider] = await resolvePiProviderCatalog(
    { ...router, FARMSLOT_PI_ROUTER_ID: 'localsparks', FARMSLOT_PI_ROUTER_MAX_IMAGES: '50' },
    { fetchImpl: modelsFetch('GLM-5.3-Flash-s1234') },
  );
  assert.deepEqual(provider.models[0].inputLimits, { images: { maxPerRequest: 50 } });
  // Registration keeps the cap for the provider and its router alias.
  assert.deepEqual(piSdkModels(provider.models)[0].inputLimits, provider.models[0].inputLimits);
  const [overridden] = await resolvePiProviderCatalog(
    {
      ...router,
      FARMSLOT_PI_ROUTER_MAX_IMAGES: '50',
      FARMSLOT_PI_ROUTER_MODEL_LIMITS: JSON.stringify({ 'GLM-5.3-Flash-s12': { maxImages: 20 } }),
    },
    { fetchImpl: modelsFetch('GLM-5.3-Flash-s12') },
  );
  assert.equal(overridden.models[0].inputLimits.images.maxPerRequest, 20);
  const [uncapped] = await resolvePiProviderCatalog(router, { fetchImpl: modelsFetch('model') });
  assert.equal(uncapped.models[0].inputLimits, undefined);
  for (const [name, value] of [
    ['FARMSLOT_PI_ROUTER_MAX_IMAGES', 'many'],
    ['FARMSLOT_PI_ROUTER_MODEL_LIMITS', JSON.stringify({ model: { maxImages: 0 } })],
  ])
    await assert.rejects(
      resolvePiProviderCatalog({ ...router, [name]: value }, { fetchImpl: modelsFetch('model') }),
      new RegExp(name),
    );
});

async function checkHook(extensionUrl) {
  const assert = (await import('node:assert/strict')).default;
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = (await import('node:path')).default;
  const { default: install } = await import(extensionUrl);

  const root = mkdtempSync(path.join(tmpdir(), 'pi-image-cap-'));
  const events = new Map();
  const entries = [];
  const pi = {
    on: (name, handler) => events.set(name, handler),
    appendEntry: (type, data) => entries.push({ type, data }),
  };
  const env = {
    PI_CODING_AGENT_DIR: path.join(root, 'agent'),
    FARMSLOT_PI_OLLAMA: '0',
    FARMSLOT_OBS_DIR: root,
    FARMSLOT_PI_ROUTER_ID: 'localsparks',
    FARMSLOT_PI_ROUTER_MAX_IMAGES: '50',
  };
  // A bad setting refuses configuration at load, even for a source that is not configured.
  process.env = { ...env, FARMSLOT_PI_LITELLM_MAX_IMAGES: 'many' };
  await assert.rejects(install({ on() {} }), /FARMSLOT_PI_LITELLM_MAX_IMAGES/);
  process.env = { ...env, FARMSLOT_PI_MAX_IMAGE_BYTES: 'many' };
  await assert.rejects(install({ on() {} }), /FARMSLOT_PI_MAX_IMAGE_BYTES/);
  process.env = env;
  const system = { role: 'system', content: '', sections: { preamble: 'prompt' } };
  const shots = Array.from({ length: 51 }, (_, n) => ({
    role: 'toolResult',
    toolCallId: `t${n}`,
    toolName: 'read',
    content: [{ type: 'image', data: `img-${n}`, mimeType: 'image/png' }],
  }));
  const messages = [system, ...shots];
  const count = (list) =>
    list
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .filter((block) => block.type === 'image').length;
  try {
    await install(pi);
    assert.equal(events.has('context'), false, 'the trim does not rewrite the system messages');
    const hook = events.get('context_with_system');
    // The selected model declares no cap: the pool's router setting applies.
    const model = { provider: 'localsparks', id: 'GLM-5.3-Flash-s1234' };
    const request = (list, hasUI) =>
      hook({ type: 'context_with_system', messages: list }, { model, hasUI });
    const capped = await request(messages, true);
    assert.equal(count(capped.messages), 41);
    assert.equal(capped.messages[0], system, 'the leading system message is kept as it was');
    assert.equal(capped.messages.length, messages.length);
    // The drop is recorded once per batch: repeating it adds nothing.
    await request(messages, true);
    const record = { type: 'farmslot-image-cap', data: { dropped: 10, images: 51 } };
    assert.deepEqual(entries, [record]);
    // Under the cap again (after compaction), the next drop is recorded even at the same count.
    assert.equal(await request(messages.slice(0, 40), true), undefined);
    await request(messages, false);
    assert.deepEqual(entries, [record, record]);
    // Without a model/provider count cap, the safe default (4 images) trims 51 small images to 4.
    const defaultCountCapped = await hook(
      { type: 'context_with_system', messages },
      { model: { provider: 'xai', id: 'grok' }, hasUI: true },
    );
    assert.equal(count(defaultCountCapped.messages), 4);
    // FARMSLOT_PI_MAX_IMAGES=0 disables the default count cap so small images stay unchanged.
    process.env = { ...env, FARMSLOT_PI_MAX_IMAGES: '0' };
    assert.equal(
      await hook(
        { type: 'context_with_system', messages },
        { model: { provider: 'xai', id: 'grok' }, hasUI: true },
      ),
      undefined,
      'disabling the default count cap keeps small images unchanged under the default byte cap',
    );
    process.env = env;
    // Even under the default 4-image count cap, the default 1 MiB byte cap trims oversized image
    // history before requests hit gateway/provider 413 payload limits.
    const bigPayload = 'a'.repeat(350 * 1024);
    const heavyMessages = [
      system,
      ...Array.from({ length: 4 }, (_, n) => ({
        role: 'toolResult',
        toolCallId: `big-${n}`,
        toolName: 'read',
        content: [{ type: 'image', data: bigPayload, mimeType: 'image/png' }],
      })),
    ];
    const byteCapped = await hook(
      { type: 'context_with_system', messages: heavyMessages },
      { model: { provider: 'xai', id: 'grok' }, hasUI: true },
    );
    assert.equal(count(byteCapped.messages), 2);
    // FARMSLOT_PI_MAX_IMAGE_BYTES=0 disables the default byte cap.
    process.env = { ...env, FARMSLOT_PI_MAX_IMAGE_BYTES: '0' };
    assert.equal(
      await hook(
        { type: 'context_with_system', messages: heavyMessages },
        { model: { provider: 'xai', id: 'grok' }, hasUI: true },
      ),
      undefined,
    );
    process.env = env;
  } finally {
    await events.get('session_shutdown')?.({});
    rmSync(root, { recursive: true, force: true });
  }
}

test('the pi observability extension trims each request to the selected model cap', () => {
  const extension = new URL('./pi-farmslot-observability.ts', import.meta.url).href;
  const result = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--input-type=module',
      '--eval',
      `await (${checkHook.toString()})(${JSON.stringify(extension)});`,
    ],
    { encoding: 'utf8', timeout: 8000 },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  // Only the request without a TUI writes the line to stderr.
  assert.equal(
    result.stderr.match(/\[farmslot-pi\] image cap \{"dropped":10,"images":51\}/g)?.length,
    1,
    result.stderr,
  );
});

const runAsync = promisify(execFile);
const piLookup = spawnSync('which', ['pi'], { encoding: 'utf8' });
const piBinary = piLookup.status === 0 ? piLookup.stdout.trim() : undefined;

test(
  'real Pi request over a 1 MiB server body limit fails with 413 uncapped and succeeds with byte cap',
  { skip: piBinary ? false : 'pi CLI is absent' },
  async (t) => {
    const bodyLimitBytes = 1024 * 1024;
    const received = [];
    const server = createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'fixture-model' }] }));
        return;
      }
      if (req.url === '/v1/model/info') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (req.url === '/v1/chat/completions') {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          const raw = Buffer.concat(chunks);
          const payload = JSON.parse(raw.toString('utf8'));
          const imageCount = (payload.messages ?? []).reduce(
            (sum, msg) =>
              sum +
              (Array.isArray(msg.content)
                ? msg.content.filter((part) => part?.type === 'image_url' || part?.type === 'image')
                    .length
                : 0),
            0,
          );
          if (raw.byteLength > bodyLimitBytes) {
            received.push({ status: 413, bytes: raw.byteLength, imageCount });
            res.writeHead(413, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                type: 'error',
                error: { type: 'request_too_large', message: 'Request entity too large.' },
              }),
            );
            return;
          }
          received.push({ status: 200, bytes: raw.byteLength, imageCount });
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(
            `data: ${JSON.stringify({
              id: 'synthetic-completion',
              object: 'chat.completion.chunk',
              created: 1,
              model: 'fixture-model',
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant', content: 'fixture-ok' },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            })}\n\ndata: [DONE]\n\n`,
          );
        });
        return;
      }
      res.writeHead(404).end();
    });
    t.after(() => {
      server.closeAllConnections();
      return new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;

    const root = mkdtempSync(path.join(tmpdir(), 'pi-image-bytes-live-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const agentDir = path.join(root, 'agent');
    mkdirSync(agentDir, { recursive: true });
    // Inject 5 x 300 KiB base64 images into context before observability's context_with_system cap.
    const injectorPath = path.join(root, 'inject-images.mjs');
    writeFileSync(
      injectorPath,
      `export default function (pi) {
        const blob = 'A'.repeat(300 * 1024);
        pi.on('context', (event) => ({
          messages: [
            ...Array.from({ length: 5 }, (_, n) => ({
              role: 'user',
              content: [
                { type: 'text', text: 'evidence ' + n },
                { type: 'image', data: blob, mimeType: 'image/png' },
              ],
            })),
            ...event.messages,
          ],
        }));
      }\n`,
    );
    const observabilityPath = fileURLToPath(
      new URL('./pi-farmslot-observability.ts', import.meta.url),
    );
    const runPi = async (maxImageBytes, extraEnv = {}) => {
      const env = {
        PATH: process.env.PATH,
        HOME: root,
        PI_CODING_AGENT_DIR: agentDir,
        NO_COLOR: '1',
        FARMSLOT_OBS_DIR: path.join(root, 'obs'),
        FARMSLOT_PI_OLLAMA: '0',
        LITELLM_URL: baseUrl,
        LITELLM_API_KEY: 'synthetic-key',
        ...(maxImageBytes !== undefined
          ? { FARMSLOT_PI_MAX_IMAGE_BYTES: String(maxImageBytes) }
          : {}),
        ...extraEnv,
      };
      const child = runAsync(
        piBinary,
        [
          '--mode',
          'json',
          '--print',
          '--no-session',
          '--no-tools',
          '--no-extensions',
          '--thinking',
          'off',
          '-e',
          injectorPath,
          '-e',
          observabilityPath,
          '--model',
          'litellm/fixture-model',
          'Check evidence',
        ],
        { cwd: root, env, timeout: 15_000 },
      );
      child.child.stdin?.end();
      return child;
    };

    // Uncapped: Pi serializes all 5 images (~1.5 MiB) and hits the 1 MiB server limit with 413.
    const uncappedResult = await runPi(0, { FARMSLOT_PI_MAX_IMAGES: '0' }).catch((error) => error);
    const uncappedOutput = `${uncappedResult.stdout ?? ''}${uncappedResult.stderr ?? ''}`;
    const uncapped = received.at(-1);
    assert.ok(uncapped, 'uncapped Pi request reached the server');
    assert.equal(uncapped.status, 413);
    assert.equal(uncapped.imageCount, 5);
    assert.ok(uncapped.bytes > bodyLimitBytes);
    assert.match(uncappedOutput, /413|request_too_large|Request entity too large/i);

    // Stock defaults (no env overrides): 4-image + 1 MiB caps trim 5 x 300 KiB -> 3 x 300 KiB (900 KiB) and succeed 200.
    const defaultRun = await runPi(undefined);
    const defaultReq = received.at(-1);
    assert.ok(defaultReq, 'default-capped Pi request reached the server');
    assert.equal(defaultReq.status, 200);
    assert.equal(defaultReq.imageCount, 3);
    assert.ok(defaultReq.bytes < bodyLimitBytes);
    assert.match(defaultRun.stdout, /fixture-ok/);

    // Explicit 700 KiB cap: Pi trims oldest 3 images (leaving 2 x 300 KiB) and the server accepts 200.
    const { stdout } = await runPi(700 * 1024);
    const capped = received.at(-1);
    assert.ok(capped, 'capped Pi request reached the server');
    assert.equal(capped.status, 200);
    assert.equal(capped.imageCount, 2);
    assert.ok(capped.bytes < bodyLimitBytes);
    assert.match(stdout, /fixture-ok/);

    // Model maxRequestBytes matching the 1 MiB server limit reserves room for prompt/JSON overhead:
    // 3 x 340 KiB = 1020 KiB images alone fit 1 MiB, but serialized with prompt/JSON they exceed 1 MiB.
    writeFileSync(
      path.join(agentDir, 'models.json'),
      JSON.stringify({
        providers: {
          litellm: {
            baseUrl,
            apiKey: 'synthetic-key',
            api: 'openai-completions',
            models: [
              {
                id: 'bounded-model',
                name: 'bounded-model',
                reasoning: false,
                input: ['text', 'image'],
                contextWindow: 128000,
                maxTokens: 4096,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                inputLimits: { maxRequestBytes: bodyLimitBytes },
              },
            ],
          },
        },
      }),
    );
    const tightInjectorPath = path.join(root, 'inject-tight.mjs');
    writeFileSync(
      tightInjectorPath,
      `export default function (pi) {
        const blob = 'B'.repeat(340 * 1024);
        pi.on('context', (event) => ({
          messages: [
            ...Array.from({ length: 3 }, (_, n) => ({
              role: 'user',
              content: [
                { type: 'text', text: 'evidence ' + n + ' ' + 'p'.repeat(16 * 1024) },
                { type: 'image', data: blob, mimeType: 'image/png' },
              ],
            })),
            ...event.messages,
          ],
        }));
      }\n`,
    );
    const tightChild = runAsync(
      piBinary,
      [
        '--mode',
        'json',
        '--print',
        '--no-session',
        '--no-tools',
        '--no-extensions',
        '--thinking',
        'off',
        '-e',
        tightInjectorPath,
        '-e',
        observabilityPath,
        '--model',
        'litellm/bounded-model',
        'Check tight evidence',
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          PI_CODING_AGENT_DIR: agentDir,
          NO_COLOR: '1',
          FARMSLOT_OBS_DIR: path.join(root, 'obs'),
          FARMSLOT_PI_OLLAMA: '0',
          LITELLM_URL: baseUrl,
          LITELLM_API_KEY: 'synthetic-key',
        },
        timeout: 15_000,
      },
    );
    tightChild.child.stdin?.end();
    const tightResult = await tightChild;
    const tightReq = received.at(-1);
    assert.ok(tightReq, 'bounded-model Pi request reached the server');
    assert.equal(tightReq.status, 200);
    assert.equal(tightReq.imageCount, 2);
    assert.ok(tightReq.bytes < bodyLimitBytes);
    assert.match(tightResult.stdout, /fixture-ok/);
  },
);

test('assertPiLimitSettings rejects invalid FARMSLOT_PI_429_* settings', () => {
  for (const [name, value] of [
    ['FARMSLOT_PI_429_MAX_WAIT_MS', '-5'],
    ['FARMSLOT_PI_429_MAX_WAIT_MS', 'soon'],
    ['FARMSLOT_PI_429_BASE_DELAY_MS', '0'],
    ['FARMSLOT_PI_429_MAX_DELAY_MS', '0'],
  ]) {
    assert.throws(
      () => assertPiLimitSettings({ [name]: value }),
      PiProviderConfigurationError,
      `expected ${name}=${value} to fail validation`,
    );
  }
  assert.doesNotThrow(() =>
    assertPiLimitSettings({
      FARMSLOT_PI_429_MAX_WAIT_MS: '0',
      FARMSLOT_PI_429_BASE_DELAY_MS: '1000',
      FARMSLOT_PI_429_MAX_DELAY_MS: '10000',
    }),
  );
});

test(
  'real Pi native and observability extensions cap router images and recover from transient 429 concurrency errors',
  { skip: piBinary ? false : 'pi CLI is absent' },
  async (t) => {
    let fail429Remaining = 0;
    const requests = [];
    const server = createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'vision-model' }] }));
        return;
      }
      if (req.url === '/v1/chat/completions') {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const imageCount = (payload.messages ?? []).reduce(
            (sum, msg) =>
              sum +
              (Array.isArray(msg.content)
                ? msg.content.filter((part) => part?.type === 'image_url' || part?.type === 'image')
                    .length
                : 0),
            0,
          );
          if (fail429Remaining > 0) {
            fail429Remaining -= 1;
            requests.push({ status: 429, imageCount });
            res.writeHead(429, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                message: 'too much image work in flight: try again in a few seconds',
                type: 'rate_limit_error',
                code: 429,
              }),
            );
            return;
          }
          requests.push({ status: 200, imageCount });
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(
            `data: ${JSON.stringify({
              id: 'synthetic-429-ok',
              object: 'chat.completion.chunk',
              created: 1,
              model: 'vision-model',
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant', content: 'recovered-ok' },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            })}\n\ndata: [DONE]\n\n`,
          );
        });
        return;
      }
      res.writeHead(404).end();
    });
    t.after(() => {
      server.closeAllConnections();
      return new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;

    const root = mkdtempSync(path.join(tmpdir(), 'pi-native-media-429-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const agentDir = path.join(root, 'agent');
    mkdirSync(agentDir, { recursive: true });
    // Disable Pi's built-in auto-retry so recovery proves the Farmslot 429 backoff wrapper itself.
    writeFileSync(
      path.join(agentDir, 'settings.json'),
      JSON.stringify({ retry: { enabled: false } }),
    );
    writeFileSync(
      path.join(agentDir, 'models.json'),
      JSON.stringify({
        providers: {
          'vision-router': {
            baseUrl,
            apiKey: 'synthetic-key',
            api: 'openai-completions',
            models: [
              {
                id: 'vision-model',
                name: 'vision-model',
                reasoning: false,
                input: ['text', 'image'],
                contextWindow: 128000,
                maxTokens: 4096,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              },
            ],
          },
        },
      }),
    );

    const injectorPath = path.join(root, 'inject-15-images.mjs');
    const tinyPngBase64 = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90,
      0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]).toString('base64');
    writeFileSync(
      injectorPath,
      `export default function (pi) {
        const png = ${JSON.stringify(tinyPngBase64)};
        pi.on('context', (event) => ({
          messages: [
            ...Array.from({ length: 15 }, (_, n) => ({
              role: 'user',
              content: [
                { type: 'text', text: 'shot ' + n },
                { type: 'image', data: png, mimeType: 'image/png' },
              ],
            })),
            ...event.messages,
          ],
        }));
      }\n`,
    );

    const nativeExtPath = fileURLToPath(
      new URL('../../packages/agent-runtime/scripts/pi-bash-timeout.mjs', import.meta.url),
    );
    const observabilityPath = fileURLToPath(
      new URL('./pi-farmslot-observability.ts', import.meta.url),
    );

    // 0. With both Pi auto-retry and the Farmslot 429 wrapper disabled, a 429 fails on attempt 1.
    fail429Remaining = 2;
    const disabledChild = runAsync(
      piBinary,
      [
        '--mode',
        'json',
        '--print',
        '--no-session',
        '--no-tools',
        '--no-extensions',
        '--thinking',
        'off',
        '-e',
        injectorPath,
        '-e',
        nativeExtPath,
        '--model',
        'vision-router/vision-model',
        'Check shots without 429 retry',
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          PI_CODING_AGENT_DIR: agentDir,
          NO_COLOR: '1',
          FARMSLOT_PI_ROUTER_ID: 'vision-router',
          FARMSLOT_PI_ROUTER_MAX_IMAGES: '12',
          FARMSLOT_PI_429_MAX_WAIT_MS: '0',
        },
        timeout: 15_000,
      },
    );
    disabledChild.child.stdin?.end();
    const disabledResult = await disabledChild.catch((error) => error);
    const disabledOutput = `${disabledResult.stdout ?? ''}${disabledResult.stderr ?? ''}`;
    assert.match(disabledOutput, /429|too much image work in flight/i);
    assert.deepEqual(
      requests.map((entry) => entry.status),
      [429],
    );
    assert.equal(requests[0].imageCount, 11);

    // 1. Native Pi extension enforces FARMSLOT_PI_ROUTER_MAX_IMAGES=12 and retries 2x transient 429s.
    requests.length = 0;
    fail429Remaining = 2;
    const nativeChild = runAsync(
      piBinary,
      [
        '--mode',
        'json',
        '--print',
        '--no-session',
        '--no-tools',
        '--no-extensions',
        '--thinking',
        'off',
        '-e',
        injectorPath,
        '-e',
        nativeExtPath,
        '--model',
        'vision-router/vision-model',
        'Check shots',
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          PI_CODING_AGENT_DIR: agentDir,
          NO_COLOR: '1',
          FARMSLOT_PI_ROUTER_ID: 'vision-router',
          FARMSLOT_PI_ROUTER_MAX_IMAGES: '12',
          FARMSLOT_PI_429_BASE_DELAY_MS: '25',
          FARMSLOT_PI_429_MAX_DELAY_MS: '50',
          FARMSLOT_PI_429_MAX_WAIT_MS: '500',
        },
        timeout: 15_000,
      },
    );
    nativeChild.child.stdin?.end();
    const nativeResult = await nativeChild;
    assert.match(nativeResult.stdout, /recovered-ok/);
    assert.equal(requests.length, 3);
    assert.deepEqual(
      requests.map((entry) => entry.status),
      [429, 429, 200],
    );
    // 15 images over cap 12 -> 20% batch of 2 -> drops 4, leaves 11 <= 12.
    assert.equal(requests.at(-1).imageCount, 11);

    // 2. Observability extension also retries transient 429s and recovers with 200.
    requests.length = 0;
    fail429Remaining = 2;
    const obsChild = runAsync(
      piBinary,
      [
        '--mode',
        'json',
        '--print',
        '--no-session',
        '--no-tools',
        '--no-extensions',
        '--thinking',
        'off',
        '-e',
        injectorPath,
        '-e',
        observabilityPath,
        '--model',
        'vision-router/vision-model',
        'Check shots via observability',
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          PI_CODING_AGENT_DIR: agentDir,
          NO_COLOR: '1',
          FARMSLOT_OBS_DIR: path.join(root, 'obs'),
          FARMSLOT_PI_OLLAMA: '0',
          FARMSLOT_PI_ROUTER_ID: 'vision-router',
          FARMSLOT_PI_ROUTER_MAX_IMAGES: '12',
          FARMSLOT_PI_429_BASE_DELAY_MS: '25',
          FARMSLOT_PI_429_MAX_DELAY_MS: '50',
          FARMSLOT_PI_429_MAX_WAIT_MS: '500',
        },
        timeout: 15_000,
      },
    );
    obsChild.child.stdin?.end();
    const obsResult = await obsChild;
    assert.match(obsResult.stdout, /recovered-ok/);
    assert.deepEqual(
      requests.map((entry) => entry.status),
      [429, 429, 200],
    );
    assert.equal(requests.at(-1).imageCount, 11);

    // 3. Real `pi --mode rpc` prompt with a 6-frame animated GIF + 8 static PNGs (14 frames > 12).
    const gif6 = Buffer.concat([
      Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]),
      ...Array.from({ length: 6 }, () =>
        Buffer.from([
          0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x4c, 0x01, 0x00,
        ]),
      ),
      Buffer.from([0x3b]),
    ]).toString('base64');
    const rpcInjectorPath = path.join(root, 'inject-rpc-gif.mjs');
    writeFileSync(
      rpcInjectorPath,
      `export default function (pi) {
        const png = ${JSON.stringify(tinyPngBase64)};
        const gif = ${JSON.stringify(gif6)};
        pi.on('context', (event) => ({
          messages: [
            ...Array.from({ length: 8 }, (_, n) => ({
              role: 'user',
              content: [{ type: 'image', data: png, mimeType: 'image/png' }],
            })),
            { role: 'user', content: [{ type: 'image', data: gif, mimeType: 'image/gif' }] },
            ...event.messages,
          ],
        }));
      }\n`,
    );
    requests.length = 0;
    fail429Remaining = 1;
    const rpcStdout = await new Promise((resolve, reject) => {
      const child = spawn(
        piBinary,
        [
          '--mode',
          'rpc',
          '--no-session',
          '--no-tools',
          '--no-extensions',
          '--thinking',
          'off',
          '-e',
          rpcInjectorPath,
          '-e',
          nativeExtPath,
          '--model',
          'vision-router/vision-model',
        ],
        {
          cwd: root,
          env: {
            PATH: process.env.PATH,
            HOME: root,
            PI_CODING_AGENT_DIR: agentDir,
            NO_COLOR: '1',
            FARMSLOT_PI_ROUTER_ID: 'vision-router',
            FARMSLOT_PI_ROUTER_MAX_IMAGES: '12',
            FARMSLOT_PI_429_BASE_DELAY_MS: '25',
            FARMSLOT_PI_429_MAX_DELAY_MS: '50',
            FARMSLOT_PI_429_MAX_WAIT_MS: '500',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill('SIGTERM');
          reject(new Error(`pi --mode rpc timed out; stdout=${stdout}`));
        }
      }, 15_000);
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
        if (!settled && stdout.includes('agent_settled')) {
          settled = true;
          clearTimeout(timer);
          child.stdin.end();
          child.kill('SIGTERM');
          resolve(stdout);
        }
      });
      child.on('error', (error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
      });
      child.on('exit', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(stdout);
        }
      });
      child.stdin.write(
        `${JSON.stringify({ id: 'p1', type: 'prompt', message: 'Check animated GIF' })}\n`,
      );
    });
    assert.match(rpcStdout, /recovered-ok/);
    assert.deepEqual(
      requests.map((entry) => entry.status),
      [429, 200],
    );
    // 8 static PNGs (8 frames) + 1 animated 6-frame GIF (6 frames) = 14 frames > 12 -> drops 2 PNGs,
    // keeping 6 PNGs + 1 GIF (7 image blocks, 12 frames <= 12).
    assert.equal(requests.at(-1).imageCount, 7);
  },
);
