import assert from 'node:assert/strict';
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
  resolveLiteLlmBaseUrl,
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

test('loadLiteLlmPrices falls back to Pi models.json baseUrl while honoring explicit disables', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'litellm-pi-models-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const piDir = path.join(root, '.pi', 'agent');
  const cacheDir = path.join(root, 'cache');
  await mkdir(piDir, { recursive: true });
  await writeFile(
    path.join(piDir, 'models.json'),
    JSON.stringify({
      providers: {
        litellm: {
          baseUrl: 'https://models-fallback.invalid/v1',
          apiKey: '${LITELLM_CUSTOM_API_KEY}',
        },
      },
    }),
  );
  let calls = 0;
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    calls++;
    assert.equal(String(url), 'https://models-fallback.invalid/v1/model/info');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer resolved-from-env');
    return Response.json(payload);
  };
  const env = { HOME: root, LITELLM_CUSTOM_API_KEY: 'resolved-from-env' };
  assert.equal(await resolveLiteLlmBaseUrl(env), 'https://models-fallback.invalid/v1');
  const route = await loadLiteLlmRoutePrices({ environment: env, cacheDir, fetchImpl });
  assert.equal(route?.prices.get('fixture-sonnet')?.input, 2);
  assert.equal(calls, 1);

  // Disallowed env-var names ($GH_TOKEN, ${GH_TOKEN}, GH_TOKEN) must never resolve or leak secrets.
  for (const disallowed of ['$GH_TOKEN', '${GH_TOKEN}', 'GH_TOKEN', '${OPENAI_API_KEY}']) {
    await writeFile(
      path.join(piDir, 'models.json'),
      JSON.stringify({
        providers: {
          litellm: {
            baseUrl: 'https://models-fallback.invalid/v1',
            apiKey: disallowed,
          },
        },
      }),
    );
    assert.equal(
      (
        await loadLiteLlmPrices({
          environment: { HOME: root, GH_TOKEN: 'ghp_secret', OPENAI_API_KEY: 'sk-openai' },
          cacheDir,
          fetchImpl,
        })
      ).size,
      0,
      `disallowed env ref ${disallowed} must not resolve`,
    );
  }
  assert.equal(calls, 1);

  // Explicit disable via allowPiModelsFallback: false or empty LITELLM_URL suppresses fallback.
  assert.equal(await resolveLiteLlmBaseUrl(env, { allowPiModelsFallback: false }), undefined);
  assert.equal(
    (
      await loadLiteLlmPrices({
        environment: env,
        allowPiModelsFallback: false,
        cacheDir,
        fetchImpl,
      })
    ).size,
    0,
  );
  assert.equal(
    (
      await loadLiteLlmPrices({
        environment: { ...env, LITELLM_URL: '' },
        cacheDir,
        fetchImpl,
      })
    ).size,
    0,
  );
  assert.equal(calls, 1);
});

test('models.json supports JSONC comments, trailing commas, and keeps credentials bound to their endpoint', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'litellm-jsonc-bound-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const piDir = path.join(root, '.pi', 'agent');
  const cacheDir = path.join(root, 'cache');
  await mkdir(piDir, { recursive: true });
  await writeFile(
    path.join(piDir, 'models.json'),
    [
      '// Pi models.json with JSONC comments and trailing commas',
      '{',
      '  /* block comment */',
      '  "providers": {',
      '    "litellm": {',
      '      "baseUrl": "https://endpoint-b.invalid/v1", // inline comment after URL',
      '      "apiKey": "sk-endpoint-b-literal",',
      '    },',
      '  },',
      '}',
    ].join('\n'),
  );
  const seen: Array<{ url: string; auth: string | null }> = [];
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), auth: new Headers(init?.headers).get('Authorization') });
    return Response.json(payload);
  };

  // Cross-endpoint rejection 1: env URL (endpoint A) without key must NEVER use endpoint B's key from models.json.
  assert.equal(
    (
      await loadLiteLlmPrices({
        environment: { HOME: root, LITELLM_URL: 'https://endpoint-a.invalid/v1' },
        cacheDir,
        fetchImpl,
      })
    ).size,
    0,
  );
  assert.equal(seen.length, 0);

  // Matching canonical endpoint (with or without /v1) accepts the bound key from JSONC models.json.
  const matched = await loadLiteLlmPrices({
    environment: { HOME: root, LITELLM_URL: 'https://endpoint-b.invalid' },
    cacheDir,
    fetchImpl,
  });
  assert.equal(matched.get('fixture-sonnet')?.input, 2);
  assert.deepEqual(seen, [
    { url: 'https://endpoint-b.invalid/v1/model/info', auth: 'Bearer sk-endpoint-b-literal' },
  ]);

  // Explicit LITELLM_API_KEY opt-out prevents using models.json's key even for the matching endpoint.
  assert.equal(
    (
      await loadLiteLlmPrices({
        environment: { HOME: root, LITELLM_URL: 'https://endpoint-b.invalid', LITELLM_API_KEY: '' },
        cacheDir,
        fetchImpl,
      })
    ).size,
    0,
  );
  assert.equal(seen.length, 1);

  // Cross-endpoint rejection 2: models.json without apiKey must NEVER pair its baseUrl with an unrelated env LITELLM_API_KEY.
  await writeFile(
    path.join(piDir, 'models.json'),
    JSON.stringify({ providers: { litellm: { baseUrl: 'https://endpoint-c.invalid/v1' } } }),
  );
  assert.equal(
    (
      await loadLiteLlmPrices({
        environment: { HOME: root, LITELLM_API_KEY: 'sk-unrelated-env-key' },
        cacheDir,
        fetchImpl,
      })
    ).size,
    0,
  );
  assert.equal(seen.length, 1);
});

test('models.json fallback prices do not overwrite or misprice turns served by another endpoint', async (t) => {
  const { liteLlmEndpointId } =
    await import('@farmslot/agent-runtime/scripts/litellm-endpoint.cjs');
  const root = await mkdtemp(path.join(os.tmpdir(), 'litellm-endpoint-match-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const piDir = path.join(root, '.pi', 'agent');
  const cacheDir = path.join(root, 'cache');
  await mkdir(piDir, { recursive: true });
  const endpointA = 'https://endpoint-a.invalid/v1';
  const endpointB = 'https://endpoint-b.invalid/v1';
  await writeFile(
    path.join(piDir, 'models.json'),
    JSON.stringify({
      providers: { litellm: { baseUrl: endpointB, apiKey: '$LITELLM_API_KEY' } },
    }),
  );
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
    HOME: root,
    LITELLM_API_KEY: 'fallback-key',
    FARMSLOT_LITELLM_PRICING_CACHE_DIR: cacheDir,
  };

  // Turn served by endpoint A with a verified quote: endpoint B fallback must NOT override it.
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

  // Turn served by endpoint A with cost: null: endpoint B fallback must NOT misprice it.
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

  // Turn served by endpoint B (matching models.json): priced cleanly at endpoint B rates (0.012).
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

  // Uniform endpoint binding: explicit env LITELLM_URL for endpoint B must also refuse to misprice
  // an unquoted (cost: null) turn recorded from endpoint A.
  assert.doesNotMatch(
    await runSessionUsage({
      repo: '',
      slotId: 'unquoted-a-env-url',
      action: 'total',
      forcedPath: unquotedAFile,
      forcedRunner: 'pi',
      environment: {
        LITELLM_URL: endpointB,
        LITELLM_API_KEY: 'fallback-key',
        FARMSLOT_LITELLM_PRICING_CACHE_DIR: cacheDir,
      },
    }),
    /cost_usd=/,
  );
});

test('malformed and unreadable models.json warn without leaking secrets and keep token accounting working', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'litellm-bad-models-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const piDir = path.join(root, '.pi', 'agent');
  await mkdir(piDir, { recursive: true });
  const modelsPath = path.join(piDir, 'models.json');
  const secret = 'sk-secret-do-not-leak-999';
  await writeFile(modelsPath, `{ "providers": { "litellm": { "apiKey": "${secret}" `);
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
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
            cost: { total: 0.000286 },
          },
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );

  const malformedOut = await runSessionUsage({
    repo: '',
    slotId: 'malformed-models',
    action: 'total',
    forcedPath: transcript,
    forcedRunner: 'pi',
    environment: { HOME: root },
  });
  assert.match(malformedOut, /total_tokens=1100/);
  assert.match(malformedOut, /cost_usd=0\.0002860000/);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Ignoring malformed JSONC in Pi models\.json/);
  assert.equal(warnings[0].includes(secret), false, 'warning must never leak file contents');

  // Unreadable models.json (EACCES) also degrades gracefully without breaking accounting.
  if (process.getuid?.() !== 0) {
    await chmod(modelsPath, 0o000);
    t.after(() => chmod(modelsPath, 0o600).catch(() => {}));
    const unreadableOut = await runSessionUsage({
      repo: '',
      slotId: 'unreadable-models',
      action: 'total',
      forcedPath: transcript,
      forcedRunner: 'pi',
      environment: { HOME: root },
    });
    assert.match(unreadableOut, /total_tokens=1100/);
    assert.match(unreadableOut, /cost_usd=0\.0002860000/);
    assert.equal(warnings.length, 2);
    assert.match(warnings[1], /Unreadable Pi models\.json/);
    assert.equal(warnings[1].includes(secret), false);
  }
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

test('ambient models.json fallback requires recorded endpoint evidence and verified quotes survive partial gateway tables', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'litellm-historical-and-partial-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const piDir = path.join(root, '.pi', 'agent');
  const cacheDir = path.join(root, 'cache');
  await mkdir(piDir, { recursive: true });
  await writeFile(
    path.join(piDir, 'models.json'),
    JSON.stringify({
      providers: {
        litellm: {
          baseUrl: 'https://ambient-models.invalid/v1',
          apiKey: '$LITELLM_API_KEY',
        },
      },
    }),
  );
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      data: [
        {
          model_name: 'historical-model',
          model_info: { input_cost_per_token: 0.00001, output_cost_per_token: 0.00002 },
        },
      ],
    }),
  );

  // Old unquoted turn with NO farmslot-model-request endpoint must NOT be retroactively priced by ambient models.json.
  const historicalFile = path.join(root, 'historical.jsonl');
  await writeFile(
    historicalFile,
    JSON.stringify({
      type: 'message',
      id: 'a1',
      timestamp: '2026-11-01T00:00:00.000Z',
      message: {
        role: 'assistant',
        provider: 'litellm',
        model: 'historical-model',
        usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
      },
    }) + '\n',
  );
  const historicalOut = await runSessionUsage({
    repo: '',
    slotId: 'historical',
    action: 'total',
    forcedPath: historicalFile,
    forcedRunner: 'pi',
    environment: {
      HOME: root,
      LITELLM_API_KEY: 'ambient-key',
      FARMSLOT_LITELLM_PRICING_CACHE_DIR: cacheDir,
    },
  });
  assert.doesNotMatch(historicalOut, /cost_usd=/);

  // Verified farmslot-model-request quote survives when a non-empty gateway table omits the model or a used category.
  const requestPrices = new Map([
    [
      JSON.stringify(['litellm', 'deepseek-v4p1-flash']),
      { input: 0.22, output: 0.66, cacheRead: 0.007, cacheWrite: 0 },
    ],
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
  const missingModelTable = new Map([
    ['other-model', { input: 1, output: 2, cacheRead: null, cacheWrite: null }],
  ]);
  const missingCacheRateTable = new Map([
    ['deepseek-v4p1-flash', { input: 0.22, output: 0.66, cacheRead: null, cacheWrite: null }],
  ]);
  assert.equal(readPiAssistantUsage(turn, requestPrices, missingModelTable)?.costUsd, 0.000293);
  assert.equal(readPiAssistantUsage(turn, requestPrices, missingCacheRateTable)?.costUsd, 0.000293);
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
