import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

import type { SlotVars } from '../core/config.js';

const nativeExec = await import('../core/exec.js');
const calls: unknown[][] = [];
let result = { stdout: 'turns=3\ntotal_tokens=124\n', stderr: '', exitCode: 0 };
mock.module('../core/exec.js', {
  namedExports: {
    ...nativeExec,
    // Only the local fixture host runs in this process; every other host is a remote slot.
    isLocal: (host: string) => host === 'localhost',
    execOnSlot: async (...args: unknown[]) => {
      calls.push(args);
      return result;
    },
  },
});
const { extractRunnerSessionUsage, extractRunWorkerSessionUsage } =
  await import('./session-usage.js');
const { makeRun } = await import('../run-completion/test-fixtures.js');
const { makeVars } = await import('../runners/test-fixtures.js');
const { claudeSessionUsageProvider } = await import('../runners/session-usage-provider.js');
const { liteLlmEndpointId } = await import('@farmslot/agent-runtime/scripts/litellm-endpoint.cjs');

test('remote usage uses supported node execution and preserves slot support selection', async () => {
  const vars = { host: 'remote.example', machine: 'remote-test', resourceVars: {} } as SlotVars;
  const parent = { stepNumber: 1, label: 'Parent step', checkedAt: '2026-11-19T00:00:00.000Z' };
  const child = { ...parent, label: 'Child rule' };
  const usage = await extractRunnerSessionUsage({
    slotId: 'slot-1',
    vars,
    runner: 'codex',
    runnerSessionId: 'conversation',
    runnerSessionPath: "/tmp/native session's.jsonl",
    checklistMarks: [child],
    parentChecklistMarks: [parent],
  });
  assert.equal(usage.turns, 3);
  assert.equal(usage.totalTokens, 124);
  assert.equal(usage.runnerSessionId, 'conversation');
  assert.equal(calls[0][0], vars);
  assert.match(String(calls[0][1]), /runSessionUsage/);
  assert.ok(
    String(calls[0][1]).includes(
      JSON.stringify({ maxBytes: 64 * 1024, parentChecklistMarks: [parent] }),
    ),
  );
  assert.equal(String(calls[0][1]).includes('scripts/session-usage.sh'), false);
  assert.deepEqual(calls[0][2], {
    timeout: 30_000,
    maxBuffer: 64 * 1024,
    selectNodeSupport: false,
  });
  result = { stdout: '', stderr: 'node transcript unavailable', exitCode: 1 };
  const failed = await extractRunnerSessionUsage({
    slotId: 'slot-1',
    vars,
    runner: 'codex',
    runnerSessionPath: '/tmp/native.jsonl',
  });
  assert.equal(failed.source, 'unavailable');
  assert.match(failed.error ?? '', /node transcript unavailable/);
  assert.equal(failed.turns, undefined);
});

test('a tmux Pi receipt carries gateway LiteLLM prices bound to their endpoint', async (t) => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), 'litellm-prices-'));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
  const apiKey = 'test-key';
  const cachePrices = (baseUrl: string, model: string, suffix = '-direct') =>
    writeFileSync(
      path.join(
        cacheDir,
        `${createHash('sha256').update(`${baseUrl}\n${apiKey}`).digest('hex')}${suffix}.json`,
      ),
      JSON.stringify({
        fetchedAt: Date.now(),
        data: [
          {
            model_name: model,
            model_info: { input_cost_per_token: 0.000004, output_cost_per_token: 0.00002 },
          },
        ],
      }),
    );
  const poolUrl = 'https://litellm.example';
  const launchUrl = 'https://litellm-launch.example';
  cachePrices(poolUrl, 'pool-model');
  cachePrices(launchUrl, 'launch-model');
  cachePrices(launchUrl, 'launch-model', '');
  const vars = makeVars({
    host: 'remote.example',
    machine: 'remote-test',
    // No project command env: the machine pool env alone carries the LiteLLM credentials.
    projectName: '',
    machineEnv: {
      LITELLM_URL: poolUrl,
      LITELLM_API_KEY: apiKey,
      FARMSLOT_LITELLM_PRICING_CACHE_DIR: cacheDir,
    },
  });
  // The launch sets both names and unsets LITELLM_URL: set, then unset, so it resolves the base URL.
  const launchPricing = {
    environment: async () => ({
      unset: ['LITELLM_URL'],
      set: {
        LITELLM_URL: poolUrl,
        LITELLM_BASE_URL: `${launchUrl}/`,
        LITELLM_API_KEY: apiKey,
        FARMSLOT_LITELLM_PRICING_CACHE_DIR: cacheDir,
      },
    }),
  };
  const remote = async (options: Partial<Parameters<typeof extractRunnerSessionUsage>[0]> = {}) => {
    calls.length = 0;
    result = { stdout: 'turns=1\ntotal_tokens=10\n', stderr: '', exitCode: 0 };
    const receipt = await extractRunnerSessionUsage({
      slotId: 'slot-1',
      vars,
      runner: 'pi',
      runnerSessionPath: '/worker/pi.jsonl',
      ...options,
    });
    // Every case still runs the receipt command and keeps its token counts.
    assert.equal(receipt.totalTokens, 10);
    return JSON.parse(
      String(calls[0][1])
        .match(/'(\{"slotId".*\})'/)![1]
        .replaceAll("'\\''", "'"),
    );
  };
  // A worker receipt: the machine pool's prices, bound to the pool's endpoint.
  const worker = await remote();
  assert.deepEqual(worker.liteLlmPrices, []);
  assert.equal(worker.liteLlmRoute.endpointId, liteLlmEndpointId(poolUrl));
  assert.deepEqual(
    worker.liteLlmRoute.prices.map(([model]: [string]) => model),
    ['pool-model'],
  );
  // A static review: its launch environment's prices and endpoint, the same digest Pi's request
  // entry records for `${launchUrl}/v1`.
  const review = await remote({ launchPricing });
  assert.equal(review.liteLlmRoute.endpointId, liteLlmEndpointId(`${launchUrl}/v1`));
  assert.deepEqual(
    review.liteLlmRoute.prices.map(([model]: [string]) => model),
    ['launch-model'],
  );
  // No gateway endpoint, prices that cannot load, or prices that cannot fit: the empty list alone,
  // so the node leaves LiteLLM turns unpriced instead of quoting them from its own lookup.
  for (const options of [
    {
      vars: makeVars({
        host: 'remote.example',
        machine: 'remote-test',
        projectName: '',
        // Isolated from any LiteLLM configuration the test process inherits.
        machineEnv: { LITELLM_URL: '', LITELLM_BASE_URL: '', LITELLM_API_KEY: '' },
      }),
    },
    {
      launchPricing: {
        environment: async () => ({
          unset: [],
          set: {
            LITELLM_BASE_URL: launchUrl,
            LITELLM_API_KEY: apiKey,
            // Not a directory: the price cache cannot be read or written.
            FARMSLOT_LITELLM_PRICING_CACHE_DIR: path.join(cacheDir, 'missing/\0'),
          },
        }),
      },
    },
    {
      launchPricing,
      // About 46 KiB of JSON that shell quoting expands past the budget.
      checklistMarks: Array.from({ length: 300 }, (_, index) => ({
        stepNumber: index + 1,
        label: "'".repeat(80),
        checkedAt: '2026-11-19T00:00:00.000Z',
      })),
    },
  ]) {
    const input = await remote(options);
    assert.deepEqual(input.liteLlmPrices, []);
    assert.equal(Object.hasOwn(input, 'liteLlmRoute'), false);
  }
  // Other runners keep their command unchanged.
  calls.length = 0;
  await extractRunnerSessionUsage({
    slotId: 'slot-1',
    vars,
    runner: 'codex',
    runnerSessionPath: '/worker/codex.jsonl',
  });
  assert.equal(String(calls[0][1]).includes('"liteLlmPrices"'), false);
  // Local static reviews keep the existing environment lookup, including older transcripts.
  const transcript = path.join(cacheDir, 'pi-local.jsonl');
  const local = async (endpoint?: string) => {
    writeFileSync(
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
            model: 'launch-model',
            cost: null,
            ...(endpoint ? { endpoint } : {}),
          },
        },
        {
          type: 'message',
          id: 'a1',
          parentId: 'r1',
          message: {
            role: 'assistant',
            provider: 'litellm',
            model: 'launch-model',
            usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 },
          },
        },
      ]
        .map((record) => JSON.stringify(record))
        .join('\n') + '\n',
    );
    return extractRunnerSessionUsage({
      slotId: 'slot-1',
      vars: makeVars({
        host: 'localhost',
        machine: 'localhost',
        projectName: '',
        machineEnv: vars.machineEnv,
      }),
      runner: 'pi',
      runnerSessionPath: transcript,
      launchPricing,
    });
  };
  for (const endpoint of [liteLlmEndpointId(`${launchUrl}/v1`), undefined]) {
    const legacy = await local(endpoint);
    assert.equal(legacy.totalTokens, 1100);
    assert.equal(legacy.costUsd, 0.006);
    assert.equal(legacy.pricingScope, undefined);
  }
});

test('successful limited receipts keep fresh totals and skip stored detail and archive reads', async (t) => {
  const vars = { host: 'remote.example', machine: 'remote-test', resourceVars: {} } as SlotVars;
  const sessions = ['/worker/remote.jsonl', '/worker/sibling.jsonl'].map(
    (runnerSessionPath, index) => ({
      contextId: 'dev',
      runnerSessionId: String(index),
      runnerSessionPath,
    }),
  );
  t.mock.method(claudeSessionUsageProvider, 'recoverSessions', async () => sessions);
  const archive = t.mock.method(
    claudeSessionUsageProvider,
    'recoverArchive',
    async () => undefined,
  );
  const totalsOnly = {
    attribution: 'issuedAt',
    toolCalls: 5,
    compactions: 1,
    toolCallsByName: { shell: 5 },
    toolCallsBeforeFirstMark: null,
    untimedToolCalls: 0,
    steps: [],
  };
  result = {
    stdout: `turns=1\ntotal_tokens=9\ncost_usd=0.02\nmodel=remote-priced-model\ntool_usage=${JSON.stringify(totalsOnly)}\nreceipt_detail_limited=yes\n`,
    stderr: '',
    exitCode: 0,
  };
  const run = makeRun({
    flowType: 'dev',
    slotId: 'remote-test',
    metrics: { nudgeCount: 0, runner: 'claude', model: 'claude-opus-5-5' },
  });
  const detail = {
    ...totalsOnly,
    attribution: 'issuedAt' as const,
    toolCallsBeforeFirstMark: 5,
    steps: [
      {
        segment: 'before-first-mark' as const,
        startedAt: '2026-11-19T00:00:00.000Z',
        endedAt: '2026-11-19T00:00:01.000Z',
        wallMs: 1000,
        stepNumber: 1,
        title: 'Obsolete checklist row',
        markedAt: '2026-11-19T00:00:01.000Z',
        toolCalls: 5,
        toolCallsByName: { shell: 5 },
        totalTokens: 9,
      },
    ],
  };
  run.sessionUsage = sessions.map((session) => ({
    runner: 'claude',
    runnerSessionPath: session.runnerSessionPath,
    runnerSessionId: session.runnerSessionId,
    measuredAt: '2026-11-19T00:00:00.000Z',
    source: 'runner-transcript',
    scope: 'session-total',
    totalTokens: 9,
    costUsd: 0.02,
    actualModel: 'remote-priced-model',
    toolUsage: detail,
  }));
  for (let read = 0; read < 2; read++) {
    const usage = await extractRunWorkerSessionUsage(run, vars);
    assert.equal(usage?.totalTokens, 18);
    assert.equal(usage?.actualModel, 'remote-priced-model');
    assert.equal(usage?.costUsd, 0.04);
    assert.equal(usage?.toolUsage?.toolCalls, 10);
    assert.deepEqual(usage?.toolUsage?.steps, []);
    assert.equal(usage?.toolUsage?.toolCallsBeforeFirstMark, null);
    assert.match(usage?.captureGaps?.[0] ?? '', /exceeds the remote receipt limit/);
  }
  assert.equal(archive.mock.callCount(), 0);
});

test('remote tmux Pi pricing uses gateway models.json and ignores remote worker PI_CODING_AGENT_DIR', async (t) => {
  const gatewayRoot = mkdtempSync(path.join(tmpdir(), 'litellm-remote-gw-models-'));
  const workerRoot = mkdtempSync(path.join(tmpdir(), 'litellm-remote-worker-models-'));
  t.after(() => {
    rmSync(gatewayRoot, { recursive: true, force: true });
    rmSync(workerRoot, { recursive: true, force: true });
  });
  const modelsUrl = 'https://models-route.invalid/v1';
  const workerUrl = 'https://worker-models-ignored.invalid/v1';
  const apiKey = 'models-key';
  writeFileSync(
    path.join(gatewayRoot, 'models.json'),
    JSON.stringify({
      providers: {
        litellm: {
          baseUrl: modelsUrl,
          apiKey: '$LITELLM_API_KEY',
        },
      },
    }),
  );
  writeFileSync(
    path.join(workerRoot, 'models.json'),
    JSON.stringify({
      providers: {
        litellm: {
          baseUrl: workerUrl,
          apiKey: 'sk-worker-ignored',
        },
      },
    }),
  );
  writeFileSync(
    path.join(
      gatewayRoot,
      `${createHash('sha256').update(`${modelsUrl}\n${apiKey}`).digest('hex')}-direct.json`,
    ),
    JSON.stringify({
      fetchedAt: Date.now(),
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
    }),
  );
  const previousEnv = { ...process.env };
  delete process.env.LITELLM_URL;
  delete process.env.LITELLM_BASE_URL;
  process.env.PI_CODING_AGENT_DIR = gatewayRoot;
  t.after(() => {
    process.env = previousEnv;
  });
  calls.length = 0;
  result = { stdout: 'turns=1\ntotal_tokens=10\n', stderr: '', exitCode: 0 };
  await extractRunnerSessionUsage({
    slotId: 'slot-models',
    vars: makeVars({
      host: 'remote.example',
      machine: 'remote-test',
      projectName: '',
      machineEnv: {
        // Remote worker's PI_CODING_AGENT_DIR must never redirect the gateway's local models.json read.
        PI_CODING_AGENT_DIR: workerRoot,
        LITELLM_API_KEY: apiKey,
        FARMSLOT_LITELLM_PRICING_CACHE_DIR: gatewayRoot,
      },
    }),
    runner: 'pi',
    runnerSessionPath: '/worker/pi.jsonl',
  });
  const payload = JSON.parse(
    String(calls[0][1])
      .match(/'(\{"slotId".*\})'/)![1]
      .replaceAll("'\\''", "'"),
  );
  assert.equal(payload.liteLlmRoute.endpointId, liteLlmEndpointId(modelsUrl));
  assert.deepEqual(payload.liteLlmRoute.prices, [
    ['deepseek-v4p1-flash', { input: 0.22, output: 0.66, cacheRead: 0.007, cacheWrite: null }],
  ]);
});

test('remote and local tmux Pi accounting honor explicit LITELLM_API_KEY unset over models.json', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'litellm-tmux-unset-key-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const modelsUrl = 'https://unset-tmux.invalid/v1';
  const literalKey = 'sk-models-literal-key';
  writeFileSync(
    path.join(root, 'models.json'),
    JSON.stringify({
      providers: { litellm: { baseUrl: modelsUrl, apiKey: literalKey } },
    }),
  );
  // Seed both direct and legacy caches so fallback would immediately price if it weren't blocked.
  for (const suffix of ['-direct', '']) {
    writeFileSync(
      path.join(
        root,
        `${createHash('sha256').update(`${modelsUrl}\n${literalKey}`).digest('hex')}${suffix}.json`,
      ),
      JSON.stringify({
        fetchedAt: Date.now(),
        data: [
          {
            model_name: 'deepseek-v4p1-flash',
            model_info: { input_cost_per_token: 2.2e-7, output_cost_per_token: 6.6e-7 },
          },
        ],
      }),
    );
  }
  const previousEnv = { ...process.env };
  process.env.PI_CODING_AGENT_DIR = root;
  process.env.LITELLM_URL = modelsUrl;
  process.env.LITELLM_API_KEY = 'sk-ambient-key';
  process.env.FARMSLOT_LITELLM_PRICING_CACHE_DIR = root;
  t.after(() => {
    process.env = previousEnv;
  });

  const launchPricing = {
    environment: async () => ({
      unset: ['LITELLM_API_KEY'],
      set: { LITELLM_URL: modelsUrl },
    }),
  };

  // Remote tmux Pi: explicit LITELLM_API_KEY unset suppresses models.json literal key -> no route.
  calls.length = 0;
  result = { stdout: 'turns=1\ntotal_tokens=10\n', stderr: '', exitCode: 0 };
  await extractRunnerSessionUsage({
    slotId: 'slot-remote-unset',
    vars: makeVars({ host: 'remote.example', machine: 'remote-test', projectName: '' }),
    runner: 'pi',
    runnerSessionPath: '/worker/pi.jsonl',
    launchPricing,
  });
  const remotePayload = JSON.parse(
    String(calls[0][1])
      .match(/'(\{"slotId".*\})'/)![1]
      .replaceAll("'\\''", "'"),
  );
  assert.deepEqual(remotePayload.liteLlmPrices, []);
  assert.equal(Object.hasOwn(remotePayload, 'liteLlmRoute'), false);

  // Local tmux Pi: explicit LITELLM_API_KEY unset suppresses models.json fallback -> unquoted turn stays unpriced.
  const transcript = path.join(root, 'pi-local-unset.jsonl');
  writeFileSync(
    transcript,
    JSON.stringify({
      type: 'message',
      id: 'a1',
      message: {
        role: 'assistant',
        provider: 'litellm',
        model: 'deepseek-v4p1-flash',
        usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
      },
    }) + '\n',
  );
  const localUsage = await extractRunnerSessionUsage({
    slotId: 'slot-local-unset',
    vars: makeVars({
      host: 'localhost',
      machine: 'localhost',
      projectName: '',
      machineEnv: { LITELLM_URL: modelsUrl, FARMSLOT_LITELLM_PRICING_CACHE_DIR: root },
    }),
    runner: 'pi',
    runnerSessionPath: transcript,
    launchPricing,
  });
  assert.equal(localUsage.totalTokens, 1100);
  assert.equal(localUsage.costUsd, null);
});

test('local tmux static review uses launchPricing set overrides rather than ambient LiteLLM env', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'litellm-local-launch-override-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ambientUrl = 'https://ambient-litellm.invalid/v1';
  const launchUrl = 'https://launch-override.invalid/v1';
  const apiKey = 'sk-launch-key';
  // Cache distinct prices for launchUrl vs ambientUrl so the quoted USD proves which endpoint was used.
  writeFileSync(
    path.join(
      root,
      `${createHash('sha256').update(`${ambientUrl}\n${apiKey}`).digest('hex')}.json`,
    ),
    JSON.stringify({
      fetchedAt: Date.now(),
      data: [
        {
          model_name: 'override-model',
          model_info: { input_cost_per_token: 0.00001, output_cost_per_token: 0.00002 },
        },
      ],
    }),
  );
  writeFileSync(
    path.join(root, `${createHash('sha256').update(`${launchUrl}\n${apiKey}`).digest('hex')}.json`),
    JSON.stringify({
      fetchedAt: Date.now(),
      data: [
        {
          model_name: 'override-model',
          model_info: { input_cost_per_token: 0.000001, output_cost_per_token: 0.000002 },
        },
      ],
    }),
  );
  const previousEnv = { ...process.env };
  process.env.LITELLM_URL = ambientUrl;
  process.env.LITELLM_API_KEY = apiKey;
  process.env.FARMSLOT_LITELLM_PRICING_CACHE_DIR = root;
  t.after(() => {
    process.env = previousEnv;
  });

  const transcript = path.join(root, 'pi-launch-override.jsonl');
  writeFileSync(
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
          model: 'override-model',
          cost: null,
          endpoint: liteLlmEndpointId(launchUrl),
        },
      },
      {
        type: 'message',
        id: 'a1',
        parentId: 'r1',
        message: {
          role: 'assistant',
          provider: 'litellm',
          model: 'override-model',
          usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  const usage = await extractRunnerSessionUsage({
    slotId: 'slot-local-override',
    vars: makeVars({
      host: 'localhost',
      machine: 'localhost',
      projectName: '',
      machineEnv: { LITELLM_URL: ambientUrl, LITELLM_API_KEY: apiKey },
    }),
    runner: 'pi',
    runnerSessionPath: transcript,
    launchPricing: {
      environment: async () => ({
        unset: ['LITELLM_URL'],
        set: {
          LITELLM_BASE_URL: launchUrl,
          LITELLM_API_KEY: apiKey,
          FARMSLOT_LITELLM_PRICING_CACHE_DIR: root,
        },
      }),
    },
  });
  assert.equal(usage.totalTokens, 1100);
  // 1000 * $1/M + 100 * $2/M = $0.0012 (launchUrl), NOT $0.012 (ambientUrl).
  assert.equal(usage.costUsd, 0.0012);
});

test('local transcript reads stay available when optional launchPricing resolution throws', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'local-usage-launch-throw-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const claudeTranscript = path.join(root, 'claude.jsonl');
  writeFileSync(
    claudeTranscript,
    JSON.stringify({
      type: 'assistant',
      sessionId: 'claude-local',
      message: {
        id: 'm1',
        model: 'claude-opus-5-5',
        usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0 },
      },
    }) + '\n',
  );
  const piTranscript = path.join(root, 'pi.jsonl');
  writeFileSync(
    piTranscript,
    JSON.stringify({
      type: 'message',
      id: 'a1',
      message: {
        role: 'assistant',
        provider: 'litellm',
        model: 'deepseek-v4p1-flash',
        usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
      },
    }) + '\n',
  );
  let launchCalls = 0;
  const throwingLaunchPricing = {
    environment: async () => {
      launchCalls++;
      throw new Error('removed project config');
    },
  };
  const localVars = makeVars({ host: 'localhost', machine: 'localhost', projectName: '' });
  const claudeUsage = await extractRunnerSessionUsage({
    slotId: 'slot-claude',
    vars: localVars,
    runner: 'claude',
    runnerSessionPath: claudeTranscript,
    launchPricing: throwingLaunchPricing,
  });
  assert.equal(claudeUsage.source, 'runner-transcript', claudeUsage.error);
  assert.equal(claudeUsage.totalTokens, 150);
  assert.equal(launchCalls, 0, 'non-Pi local transcripts skip LiteLLM launch env resolution');

  const piUsage = await extractRunnerSessionUsage({
    slotId: 'slot-pi',
    vars: localVars,
    runner: 'pi',
    runnerSessionPath: piTranscript,
    launchPricing: throwingLaunchPricing,
  });
  assert.equal(piUsage.source, 'runner-transcript', piUsage.error);
  assert.equal(piUsage.totalTokens, 1100);
  assert.equal(piUsage.costUsd, null);
  assert.equal(launchCalls, 1);
});
