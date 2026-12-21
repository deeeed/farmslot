import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  loadLiteLlmPrices,
  loadLiteLlmRoutePrices,
  parseLiteLlmPrices,
  readPiAssistantUsage,
  runSessionUsage,
} from './session-usage.js';

const payload = {
  data: [
    {
      model_name: 'fixture-sonnet',
      model_info: {
        input_cost_per_token: 0.000002,
        output_cost_per_token: 0.00001,
        cache_read_input_token_cost: 0.0000002,
        cache_creation_input_token_cost: 0.0000025,
      },
    },
    { model_name: 'unpriced', model_info: {} },
  ],
};

test('model/info prices compute every token category without trusting SDK placeholder cost', () => {
  const prices = parseLiteLlmPrices(payload);
  const message = {
    type: 'message',
    message: {
      role: 'assistant',
      provider: 'litellm',
      model: 'fixture-sonnet',
      usage: {
        input: 100,
        output: 20,
        cacheRead: 10000,
        cacheWrite: 5000,
        cost: { total: 0 },
      },
    },
  };
  const result = readPiAssistantUsage(message, undefined, prices);
  assert.equal(result?.costUsd, 0.0149);
  assert.equal(
    readPiAssistantUsage(
      { ...message, message: { ...message.message, model: 'unpriced' } },
      undefined,
      prices,
    )?.costUsd,
    null,
  );
  assert.equal(
    parseLiteLlmPrices({
      data: [{ model_name: 'bad', model_info: { input_cost_per_token: -1 } }],
    }).has('bad'),
    false,
  );
  const incomplete = parseLiteLlmPrices({
    data: [{ model_name: 'fixture-sonnet', model_info: { input_cost_per_token: 0.000002 } }],
  });
  assert.equal(readPiAssistantUsage(message, undefined, incomplete)?.costUsd, null);
});

test('prices persist across calls, refresh daily, and never persist credentials', async (t) => {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'litellm-prices-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  let calls = 0;
  let now = 100000000;
  const options = {
    baseUrl: 'https://prices.example/v1',
    apiKey: 'fixture-secret',
    cacheDir,
    now: () => now,
    fetchImpl: async (url: string | URL | Request, init?: RequestInit) => {
      calls++;
      assert.equal(url, 'https://prices.example/v1/model/info');
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer fixture-secret');
      return Response.json(payload);
    },
  };
  assert.equal((await loadLiteLlmPrices(options)).get('fixture-sonnet')?.input, 2);
  await loadLiteLlmPrices(options);
  assert.equal(calls, 1);
  now += 86400000;
  await loadLiteLlmPrices(options);
  assert.equal(calls, 2);
  const { readdir } = await import('node:fs/promises');
  const files = await readdir(cacheDir);
  assert.equal(files.length, 1);
  assert.doesNotMatch(await readFile(path.join(cacheDir, files[0]), 'utf8'), /fixture-secret/);
  now += 86400000;
  assert.equal(
    (
      await loadLiteLlmPrices({
        ...options,
        fetchImpl: async () => new Response('', { status: 503 }),
      })
    ).size,
    0,
  );
});

test('bound pricing rejects redirects and ignores the legacy cache', async (t) => {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'direct-litellm-prices-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  let redirect = true;
  const server = createServer((request, response) => {
    if (redirect && request.url === '/v1/model/info') {
      response.writeHead(307, { location: '/alternate/v1/model/info' }).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address === 'object');
  const options = { baseUrl: `http://127.0.0.1:${address.port}`, apiKey: 'fixture', cacheDir };
  assert.equal((await loadLiteLlmPrices(options)).get('fixture-sonnet')?.input, 2);
  const direct = { ...options, requireDirectResponse: true };
  assert.equal((await loadLiteLlmPrices(direct)).size, 0);
  redirect = false;
  assert.equal((await loadLiteLlmPrices(direct)).get('fixture-sonnet')?.input, 2);
  redirect = true;
  assert.equal((await loadLiteLlmPrices(direct)).get('fixture-sonnet')?.input, 2);
});

test('session extraction computes a precise LiteLLM total and marks local sessions unpriced', async (t) => {
  const { writeFile } = await import('node:fs/promises');
  const { runSessionUsage } = await import('./session-usage.js');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'litellm-session-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const previous = { ...process.env };
  t.after(() => {
    process.env = previous;
  });
  process.env.LITELLM_URL = 'https://prices.example/v1';
  process.env.LITELLM_API_KEY = 'fixture-secret';
  process.env.FARMSLOT_LITELLM_PRICING_CACHE_DIR = directory;
  t.mock.method(globalThis, 'fetch', async () => Response.json(payload));
  const file = path.join(directory, 'session.jsonl');
  const message = {
    type: 'message',
    message: {
      role: 'assistant',
      provider: 'litellm',
      model: 'fixture-sonnet',
      usage: {
        input: 4,
        output: 4,
        cacheRead: 38195,
        cacheWrite: 0,
        cost: { total: 0 },
      },
    },
  };
  const read = () =>
    runSessionUsage({
      repo: '',
      slotId: 'synthetic',
      action: 'total',
      forcedRunner: 'pi',
      forcedPath: file,
    });
  await writeFile(file, JSON.stringify(message) + '\n');
  assert.match(await read(), /cost_usd=0\.0076870000\n/);
  await writeFile(
    file,
    JSON.stringify({ ...message, message: { ...message.message, provider: 'ollama' } }) + '\n',
  );
  const local = await read();
  assert.doesNotMatch(local, /cost_usd=/);
  assert.match(local, /cost_reason=local, unpriced/);
  await writeFile(
    file,
    [message, { ...message, message: { ...message.message, model: 'unpriced' } }]
      .map((row) => JSON.stringify(row))
      .join('\n'),
  );
  const partial = await read();
  assert.doesNotMatch(partial, /cost_usd=/);
  assert.match(partial, /cost_reason=/);
});

test('gateway context tiers and one-hour cache-write rates keep their units', () => {
  const prices = parseLiteLlmPrices({
    data: [
      {
        model_name: 'fixture-tiered',
        model_info: {
          ...payload.data[0].model_info,
          input_cost_per_token_above_200k_tokens: '0.000004',
          cache_creation_input_token_cost_above_1hr: 0.000004,
        },
      },
    ],
  });
  const record = (usage: Record<string, number>) => ({
    type: 'message',
    message: { role: 'assistant', provider: 'litellm', model: 'fixture-tiered', usage },
  });
  assert.equal(
    readPiAssistantUsage(record({ input: 200001, output: 10 }), undefined, prices)?.costUsd,
    0.800104,
  );
  assert.equal(
    readPiAssistantUsage(
      record({ input: 4, output: 4, cacheWrite: 100, cacheWrite1h: 100 }),
      undefined,
      prices,
    )?.costUsd,
    0.000448,
  );
});

test('pricing honors an explicit empty environment and the base URL alias', async (t) => {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'litellm-env-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  let calls = 0;
  const fetchImpl = async (url: string | URL | Request) => {
    calls++;
    assert.equal(String(url), 'http://alias.invalid/v1/model/info');
    return Response.json(payload);
  };
  assert.equal((await loadLiteLlmPrices({ environment: {}, cacheDir, fetchImpl })).size, 0);
  assert.equal(calls, 0);
  const prices = await loadLiteLlmPrices({
    environment: {
      LITELLM_URL: '',
      LITELLM_BASE_URL: 'http://alias.invalid',
      LITELLM_API_KEY: 'synthetic-key',
    },
    cacheDir,
    fetchImpl,
  });
  assert.equal(prices.get('fixture-sonnet')?.input, 2);
  assert.equal(calls, 1);
});

test('deepseek-v4p1-flash prices cleanly when cache_creation_input_token_cost is null and cacheCreation is 0', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'litellm-deepseek-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const deepseekPayload = {
    data: [
      {
        model_name: 'deepseek-v4p1-flash',
        model_info: {
          input_cost_per_token: 2.2e-7,
          output_cost_per_token: 6.6e-7,
          cache_read_input_token_cost: 7e-9,
          cache_creation_input_token_cost: null,
        },
      },
    ],
  };
  const prices = parseLiteLlmPrices(deepseekPayload);
  const rates = prices.get('deepseek-v4p1-flash');
  assert.deepEqual(rates, {
    input: 0.22,
    output: 0.66,
    cacheRead: 0.007,
    cacheWrite: null,
  });
  const usage = readPiAssistantUsage(
    {
      type: 'message',
      message: {
        role: 'assistant',
        provider: 'litellm',
        model: 'deepseek-v4p1-flash',
        usage: {
          input: 5800,
          output: 612,
          cacheRead: 21046,
          cacheWrite: 0,
          cost: { total: 0 },
        },
      },
    },
    undefined,
    prices,
  );
  const expected = (5800 * 0.22 + 612 * 0.66 + 21046 * 0.007) / 1_000_000;
  assert.ok(usage?.costUsd != null && Math.abs(usage.costUsd - expected) < 1e-12);
  // Route-bound remote tmux Pi session matches endpoint sha256 and quotes the exact same cost.
  const endpointId = 'sha256:d9a590be457fcd5b0215a6b9a8480891c97d6a0ff272df329ccfe497b489ad9b';
  const transcript = path.join(dir, 'pi-deepseek.jsonl');
  await writeFile(
    transcript,
    [
      { type: 'message', id: 'u1', parentId: null, message: { role: 'user' } },
      {
        type: 'custom',
        customType: 'farmslot-model-request',
        id: 'r1',
        parentId: 'u1',
        data: {
          provider: 'litellm',
          model: 'deepseek-v4p1-flash',
          cost: { input: 0.22, output: 0.66, cacheRead: 0.007, cacheWrite: 0 },
          endpoint: endpointId,
        },
      },
      {
        type: 'message',
        id: 'a1',
        parentId: 'r1',
        message: {
          role: 'assistant',
          provider: 'litellm',
          model: 'deepseek-v4p1-flash',
          stopReason: 'toolUse',
          usage: {
            input: 5800,
            output: 612,
            cacheRead: 21046,
            cacheWrite: 0,
            cost: { total: expected, totalFromProvider: false },
          },
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  const routed = await runSessionUsage({
    repo: '',
    slotId: 'deepseek-route',
    action: 'total',
    forcedPath: transcript,
    forcedRunner: 'pi',
    environment: {},
    liteLlmPrices: new Map(),
    liteLlmRoute: { endpointId, prices },
  });
  assert.match(routed, new RegExp(`cost_usd=${expected.toFixed(10)}`));
  // Local lookup with LITELLM_URL set but LITELLM_API_KEY absent preserves the verified request quote.
  const localWithoutKey = await runSessionUsage({
    repo: '',
    slotId: 'deepseek-local',
    action: 'total',
    forcedPath: transcript,
    forcedRunner: 'pi',
    environment: { LITELLM_URL: 'https://litellm.example.invalid/v1' },
  });
  assert.match(localWithoutKey, new RegExp(`cost_usd=${expected.toFixed(10)}`));
  // An unquoted transcript (no farmslot-model-request) still stays unpriced without gateway prices.
  const unquoted = path.join(dir, 'pi-unquoted.jsonl');
  await writeFile(
    unquoted,
    JSON.stringify({
      type: 'message',
      id: 'a1',
      message: {
        role: 'assistant',
        provider: 'litellm',
        model: 'deepseek-v4p1-flash',
        stopReason: 'stop',
        usage: {
          input: 5800,
          output: 612,
          cacheRead: 21046,
          cacheWrite: 0,
          cost: { total: expected, totalFromProvider: false },
        },
      },
    }) + '\n',
  );
  const unpriced = await runSessionUsage({
    repo: '',
    slotId: 'deepseek-unquoted',
    action: 'total',
    forcedPath: unquoted,
    forcedRunner: 'pi',
    environment: { LITELLM_URL: 'https://litellm.example.invalid/v1' },
  });
  assert.doesNotMatch(unpriced, /cost_usd=/);
});

test('explicit LiteLLM env rates do not overwrite or misprice turns recorded from another endpoint', async (t) => {
  const { liteLlmEndpointId } =
    await import('@farmslot/agent-runtime/scripts/litellm-endpoint.cjs');
  const root = await mkdtemp(path.join(os.tmpdir(), 'litellm-endpoint-match-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cacheDir = path.join(root, 'cache');
  const endpointA = 'https://endpoint-a.invalid/v1';
  const endpointB = 'https://endpoint-b.invalid/v1';
  // Endpoint B quotes 10x higher prices for the same model id.
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    assert.equal(String(url), `${endpointB}/model/info`);
    return Response.json({
      data: [
        {
          model_name: 'shared-model',
          model_info: { input_cost_per_token: 0.00001, output_cost_per_token: 0.00002 },
        },
      ],
    });
  });

  const env = {
    LITELLM_URL: endpointB,
    LITELLM_API_KEY: 'endpoint-b-key',
    FARMSLOT_LITELLM_PRICING_CACHE_DIR: cacheDir,
  };

  // Turn served by endpoint A with a verified quote: endpoint B env must NOT override it.
  const quotedFile = path.join(root, 'quoted-a.jsonl');
  await writeFile(
    quotedFile,
    [
      { type: 'message', id: 'u1', parentId: null, message: { role: 'user' } },
      {
        type: 'custom',
        customType: 'farmslot-model-request',
        id: 'r1',
        parentId: 'u1',
        data: {
          provider: 'litellm',
          model: 'shared-model',
          cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
          endpoint: liteLlmEndpointId(endpointA),
        },
      },
      {
        type: 'message',
        id: 'a1',
        parentId: 'r1',
        message: {
          role: 'assistant',
          provider: 'litellm',
          model: 'shared-model',
          stopReason: 'stop',
          usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.0012 } },
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  assert.match(
    await runSessionUsage({
      repo: '',
      slotId: 'quoted-a',
      action: 'total',
      forcedPath: quotedFile,
      forcedRunner: 'pi',
      environment: env,
    }),
    /cost_usd=0\.0012000000/,
  );

  // Turn served by endpoint A with cost: null: endpoint B env must NOT misprice it.
  const unquotedAFile = path.join(root, 'unquoted-a.jsonl');
  await writeFile(
    unquotedAFile,
    [
      { type: 'message', id: 'u1', parentId: null, message: { role: 'user' } },
      {
        type: 'custom',
        customType: 'farmslot-model-request',
        id: 'r1',
        parentId: 'u1',
        data: {
          provider: 'litellm',
          model: 'shared-model',
          cost: null,
          endpoint: liteLlmEndpointId(endpointA),
        },
      },
      {
        type: 'message',
        id: 'a1',
        parentId: 'r1',
        message: {
          role: 'assistant',
          provider: 'litellm',
          model: 'shared-model',
          stopReason: 'stop',
          usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  assert.doesNotMatch(
    await runSessionUsage({
      repo: '',
      slotId: 'unquoted-a',
      action: 'total',
      forcedPath: unquotedAFile,
      forcedRunner: 'pi',
      environment: env,
    }),
    /cost_usd=/,
  );

  // Turn served by endpoint B (matching env): priced cleanly at endpoint B rates (0.012).
  const matchedBFile = path.join(root, 'matched-b.jsonl');
  await writeFile(
    matchedBFile,
    [
      { type: 'message', id: 'u1', parentId: null, message: { role: 'user' } },
      {
        type: 'custom',
        customType: 'farmslot-model-request',
        id: 'r1',
        parentId: 'u1',
        data: {
          provider: 'litellm',
          model: 'shared-model',
          cost: null,
          endpoint: liteLlmEndpointId(endpointB),
        },
      },
      {
        type: 'message',
        id: 'a1',
        parentId: 'r1',
        message: {
          role: 'assistant',
          provider: 'litellm',
          model: 'shared-model',
          stopReason: 'stop',
          usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  assert.match(
    await runSessionUsage({
      repo: '',
      slotId: 'matched-b',
      action: 'total',
      forcedPath: matchedBFile,
      forcedRunner: 'pi',
      environment: env,
    }),
    /cost_usd=0\.0120000000/,
  );
});

test('loadLiteLlmRoutePrices rejects redirected /v1/model/info responses', async (t) => {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'litellm-route-redirect-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  let shouldRedirect = true;
  const server = createServer((req, res) => {
    if (shouldRedirect && req.url === '/v1/model/info') {
      res.writeHead(307, { location: '/other/v1/model/info' }).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  assert.equal(
    await loadLiteLlmRoutePrices({ baseUrl, apiKey: 'fixture-key', cacheDir }),
    undefined,
  );
  shouldRedirect = false;
  const direct = await loadLiteLlmRoutePrices({ baseUrl, apiKey: 'fixture-key', cacheDir });
  assert.equal(direct?.prices.get('fixture-sonnet')?.input, 2);
});

test('empty or partial gateway tables preserve verified request quotes while rejecting unverified legacy SDK totals', () => {
  const requestPrices = new Map([
    [
      JSON.stringify(['litellm', 'deepseek-v4p1-flash']),
      { input: 0.22, output: 0.66, cacheRead: 0.007, cacheWrite: 0 },
    ],
  ]);
  const legacyPrices = new Map<string, 'legacy'>([
    [JSON.stringify(['litellm', 'deepseek-v4p1-flash']), 'legacy'],
  ]);
  const turn = {
    type: 'message',
    message: {
      role: 'assistant',
      provider: 'litellm',
      model: 'deepseek-v4p1-flash',
      usage: {
        input: 1000,
        output: 100,
        cacheRead: 1000,
        cacheWrite: 0,
        cost: { total: 0.000293, totalFromProvider: false },
      },
    },
  };
  const emptyTable = new Map();
  const missingModelTable = new Map([
    ['other-model', { input: 1, output: 2, cacheRead: null, cacheWrite: null }],
  ]);
  const missingCacheRateTable = new Map([
    ['deepseek-v4p1-flash', { input: 0.22, output: 0.66, cacheRead: null, cacheWrite: null }],
  ]);
  // Verified farmslot-model-request quote survives when gateway pricing is empty or partial.
  assert.equal(readPiAssistantUsage(turn, requestPrices, emptyTable)?.costUsd, 0.000293);
  assert.equal(readPiAssistantUsage(turn, requestPrices, missingModelTable)?.costUsd, 0.000293);
  assert.equal(readPiAssistantUsage(turn, requestPrices, missingCacheRateTable)?.costUsd, 0.000293);
  // Unverified legacy SDK totals (no recorded rates or legacy entry without rates) stay unpriced.
  assert.equal(readPiAssistantUsage(turn, undefined, emptyTable)?.costUsd, null);
  assert.equal(readPiAssistantUsage(turn, legacyPrices, emptyTable)?.costUsd, null);
  // Strict route-bound mode disables verified-quote fallback when disallowed.
  assert.equal(readPiAssistantUsage(turn, requestPrices, emptyTable, false)?.costUsd, null);
});

test('read-only or unreadable price cache directories still return live prices and preserve verified quotes', async (t) => {
  if (process.getuid?.() === 0) return;
  const root = await mkdtemp(path.join(os.tmpdir(), 'litellm-cache-resilience-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const roCache = path.join(root, 'readonly-cache');
  await mkdir(roCache, { mode: 0o500 });
  t.after(() => chmod(roCache, 0o700).catch(() => {}));
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  });

  // Read-only cache directory cannot write the cache file, but live fetched prices are still returned.
  const baseUrl = 'https://cache-resilience.invalid/v1';
  const apiKey = 'sk-do-not-log-cache-secret';
  const route = await loadLiteLlmRoutePrices({
    baseUrl,
    apiKey,
    cacheDir: roCache,
    fetchImpl: async () => Response.json(payload),
  });
  assert.equal(route?.prices.get('fixture-sonnet')?.input, 2);
  assert.ok(warnings.some((line) => /Failed to write LiteLLM price cache/.test(line)));
  assert.equal(
    warnings.some((line) => line.includes(apiKey)),
    false,
    'cache warnings must never leak API keys',
  );

  // Unreadable cache file + unreachable server still preserves token totals and verified quotes.
  const unreadableDir = path.join(root, 'unreadable-cache');
  await mkdir(unreadableDir, { recursive: true });
  const cacheFile = path.join(
    unreadableDir,
    `${createHash('sha256').update(`${baseUrl}\n${apiKey}`).digest('hex')}-direct.json`,
  );
  await writeFile(cacheFile, '{}', { mode: 0o000 });
  t.after(() => chmod(cacheFile, 0o600).catch(() => {}));
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('ECONNREFUSED');
  });
  const transcript = path.join(root, 'quoted.jsonl');
  await writeFile(
    transcript,
    [
      {
        type: 'custom',
        customType: 'farmslot-model-request',
        id: 'r1',
        data: {
          provider: 'litellm',
          model: 'deepseek-v4p1-flash',
          cost: { input: 0.22, output: 0.66, cacheRead: 0.007, cacheWrite: 0 },
        },
      },
      {
        type: 'message',
        id: 'a1',
        parentId: 'r1',
        message: {
          role: 'assistant',
          provider: 'litellm',
          model: 'deepseek-v4p1-flash',
          usage: {
            input: 1000,
            output: 100,
            cacheRead: 0,
            cacheWrite: 0,
            cost: { total: 0.000286, totalFromProvider: false },
          },
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  const out = await runSessionUsage({
    repo: '',
    slotId: 'unreadable-cache',
    action: 'total',
    forcedPath: transcript,
    forcedRunner: 'pi',
    environment: {
      LITELLM_URL: baseUrl,
      LITELLM_API_KEY: apiKey,
      FARMSLOT_LITELLM_PRICING_CACHE_DIR: unreadableDir,
    },
  });
  assert.match(out, /total_tokens=1100/);
  assert.match(out, /cost_usd=0\.0002860000/);
  assert.ok(warnings.some((line) => /Ignoring unreadable LiteLLM price cache/.test(line)));
  assert.equal(
    warnings.some((line) => line.includes(apiKey)),
    false,
  );
});

test('Pi checklist step breakdown uses verified gateway turn costs rather than raw SDK zero', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'litellm-checklist-cost-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const transcript = path.join(root, 'pi-checklist.jsonl');
  await writeFile(
    transcript,
    [
      { type: 'session', id: 'pi-checklist', cwd: root },
      {
        type: 'message',
        id: 'a1',
        timestamp: '2026-12-02T01:00:05.000Z',
        message: {
          role: 'assistant',
          provider: 'litellm',
          model: 'deepseek-v4p1-flash',
          usage: {
            input: 5800,
            output: 612,
            cacheRead: 21046,
            cacheWrite: 0,
            cost: { total: 0, totalFromProvider: false },
          },
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  const prices = new Map([
    ['deepseek-v4p1-flash', { input: 0.22, output: 0.66, cacheRead: 0.007, cacheWrite: null }],
  ]);
  const expected = (5800 * 0.22 + 612 * 0.66 + 21046 * 0.007) / 1_000_000;
  const output = await runSessionUsage({
    repo: '',
    slotId: 'pi-checklist',
    action: 'total',
    forcedPath: transcript,
    forcedRunner: 'pi',
    environment: {},
    liteLlmPrices: prices,
    checklistMarks: [
      { stepNumber: 1, label: '1. Implement', checkedAt: '2026-12-02T01:00:10.000Z' },
    ],
  });
  assert.match(output, new RegExp(`cost_usd=${expected.toFixed(10)}`));
  const toolLine = output.split('\n').find((line) => line.startsWith('tool_usage='));
  assert.ok(toolLine, 'expected tool_usage line');
  const toolUsage = JSON.parse(toolLine.slice('tool_usage='.length));
  assert.ok(toolUsage.steps.length >= 1);
  assert.ok(Math.abs(toolUsage.steps[0].costUsd - expected) < 1e-12);

  // When unpriced (empty gateway prices), checklist step costUsd is null rather than raw SDK 0.
  const unpricedOut = await runSessionUsage({
    repo: '',
    slotId: 'pi-checklist-unpriced',
    action: 'total',
    forcedPath: transcript,
    forcedRunner: 'pi',
    environment: {},
    liteLlmPrices: new Map(),
    checklistMarks: [
      { stepNumber: 1, label: '1. Implement', checkedAt: '2026-12-02T01:00:10.000Z' },
    ],
  });
  assert.doesNotMatch(unpricedOut, /cost_usd=/);
  const unpricedToolLine = unpricedOut.split('\n').find((line) => line.startsWith('tool_usage='));
  assert.ok(unpricedToolLine);
  const unpricedToolUsage = JSON.parse(unpricedToolLine.slice('tool_usage='.length));
  assert.equal(unpricedToolUsage.steps[0].costUsd, null);
});

test('a Pi session priced from the LiteLLM endpoint in Pi models.json when the env names none', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'litellm-pi-config-'));
  const seen: Array<string | undefined> = [];
  const server = createServer((request, response) => {
    seen.push(request.headers.authorization);
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const previous = { ...process.env };
  t.after(async () => {
    process.env = previous;
    server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  await writeFile(
    path.join(directory, 'models.json'),
    JSON.stringify({
      providers: {
        litellm: { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'PI_FIXTURE_KEY' },
      },
    }),
  );
  for (const name of ['LITELLM_URL', 'LITELLM_BASE_URL', 'LITELLM_API_KEY'])
    delete process.env[name];
  Object.assign(process.env, {
    PI_CODING_AGENT_DIR: directory,
    PI_FIXTURE_KEY: 'pi-fixture-secret',
    FARMSLOT_LITELLM_PRICING_CACHE_DIR: path.join(directory, 'cache'),
  });
  const file = path.join(directory, 'session.jsonl');
  const turn = (model: string) => ({
    type: 'message',
    message: {
      role: 'assistant',
      provider: 'litellm',
      model,
      usage: { input: 4, output: 4, cacheRead: 38195, cacheWrite: 0, cost: { total: 0 } },
    },
  });
  const read = () =>
    runSessionUsage({
      repo: '',
      slotId: 'synthetic',
      action: 'total',
      forcedRunner: 'pi',
      forcedPath: file,
    });
  await writeFile(file, JSON.stringify(turn('fixture-sonnet')) + '\n');
  assert.match(await read(), /cost_usd=0\.0076870000\n/);
  assert.deepEqual(seen, ['Bearer pi-fixture-secret']);
  // A model the endpoint lists no price for stays unpriced: no guessed cost.
  await writeFile(file, JSON.stringify(turn('unpriced')) + '\n');
  const unpriced = await read();
  assert.doesNotMatch(unpriced, /cost_usd=/);
  assert.match(unpriced, /cost_reason=/);
});

// Three Extension runs on deepseek-v4p1-flash-1214: the gateway total and Pi's own differ only by
// Pi's models.json cache-read rate, 0.006 USD per million where LiteLLM charges 0.003.
for (const [run, input, output, cacheRead, gatewayUsd, piUsd] of [
  ['f4d679c1', 266_381, 69_164, 25_415_616, 0.157702398, 0.233949246],
  ['e8add714', 695_538, 154_384, 89_020_168, 0.464021604, 0.731082108],
  ['854b5f4f', 738_108, 83_117, 28_611_424, 0.246420672, 0.332254944],
] as const)
  test(`a stale Pi cache-read rate never reaches the LiteLLM cost of run ${run}`, () => {
    const model = 'deepseek-v4p1-flash-1214';
    const prices = parseLiteLlmPrices({
      data: [
        {
          model_name: model,
          model_info: {
            input_cost_per_token: 1.5e-7,
            output_cost_per_token: 6e-7,
            cache_read_input_token_cost: 3e-9,
          },
        },
      ],
    });
    const piRates = { input: 0.15, output: 0.6, cacheRead: 0.006, cacheWrite: 0 };
    const usage = { input, output, cacheRead, cacheWrite: 0, cost: { total: piUsd } };
    const priced = readPiAssistantUsage(
      { type: 'message', message: { role: 'assistant', provider: 'litellm', model, usage } },
      new Map([[JSON.stringify(['litellm', model]), piRates]]),
      prices,
    );
    assert.equal(priced?.totalTokens, input + output + cacheRead);
    assert.equal(priced?.costUsd?.toFixed(9), gatewayUsd.toFixed(9));
    const staleRate = (cacheRead * (0.006 - 0.003)) / 1_000_000;
    assert.equal((piUsd - gatewayUsd).toFixed(9), staleRate.toFixed(9), 'the whole difference');
  });
