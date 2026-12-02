// Synthetic prices and transcripts, with real native extraction and authenticated run.get.
// No provider inference, occupied slots, or operator gateway writes.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Run, RunGetResult, RunnerSessionUsage } from '@farmslot/protocol';
import { CredentialStoreRuntime, CredentialStoreWriter } from '@farmslot/credential-store';

import {
  cleanupOnExit,
  connectGateway,
  freePort,
  startReaper,
  startWorkspaceProcess,
  stopProcess,
  writeJson,
} from '../lib/isolated-stack.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
assert(process.argv[2], 'Pass a new private evidence directory');
const evidence = path.resolve(process.argv[2]);
await mkdir(evidence, { mode: 0o700 });
const fixture = await mkdtemp(path.join(os.tmpdir(), 'litellm-cost-proof-'));
const reaper = startReaper();
reaper.path(fixture);
for (const directory of [
  'home',
  'pool',
  'projects/fixture',
  'runs',
  'tmux',
  'cli/bin',
  'cli/node_modules/@farmslot/slot-config',
])
  await mkdir(path.join(fixture, directory), { recursive: true });
await mkdir(path.join(fixture, 'services/gateway'), { recursive: true });
await writeJson(path.join(fixture, 'services/gateway/package.json'), {});
await writeJson(path.join(fixture, 'package.json'), { name: 'farmslot', private: true });
await writeFile(path.join(fixture, 'CLAUDE.md'), '# Isolated cost proof\n');
for (const directory of ['scripts', 'packages'])
  await symlink(path.join(root, directory), path.join(fixture, directory));
const env: NodeJS.ProcessEnv = {
  ...process.env,
  FARMSLOT_ROOT: fixture,
  TSX_TSCONFIG_PATH: path.join(root, 'services/gateway/tsconfig.json'),
  FARMSLOT_HOME: path.join(fixture, 'home'),
  FARMSLOT_POOL_DIR: path.join(fixture, 'pool'),
  FARMSLOT_PROJECTS_DIR: path.join(fixture, 'projects'),
  FARMSLOT_RUNS_DIR: path.join(fixture, 'runs'),
  FARMSLOT_NATIVE_STATE_DIR: path.join(fixture, 'native'),
  FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'fixture-owner',
  FARMSLOT_DISABLE_ORCHESTRATION: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  FARMSLOT_DISPATCH_QUEUE_FILE: path.join(fixture, 'queue.json'),
  TMUX_TMPDIR: path.join(fixture, 'tmux'),
  LITELLM_URL: '',
  LITELLM_BASE_URL: '',
  LITELLM_API_KEY: '',
  PATH: path.join(fixture, 'cli/bin') + path.delimiter + process.env.PATH,
};
delete env.TMUX;
delete env.TMUX_PANE;
Object.assign(process.env, env);
delete process.env.TMUX;
delete process.env.TMUX_PANE;
// Native accounting resolves this fixture CLI, never the machine's installed configuration.
await writeFile(path.join(fixture, 'cli/bin/farmslot'), '#!/bin/false\n', { mode: 0o755 });
await writeJson(path.join(fixture, 'cli/node_modules/@farmslot/slot-config/package.json'), {
  type: 'module',
  exports: './session-usage.ts',
});
await symlink(
  path.join(root, 'packages/slot-config/src/session-usage.ts'),
  path.join(fixture, 'cli/node_modules/@farmslot/slot-config/session-usage.ts'),
);
let gateway: ReturnType<typeof startWorkspaceProcess> | undefined;
let ui: { close(): Promise<void>; listen(): Promise<unknown> } | undefined;
let browserOpen = false;
const browserRoute = 'run/missing-review';
const cdpEnv: NodeJS.ProcessEnv = {
  ...env,
  FARMSLOT_CDP_PORT: process.env.FARMSLOT_CDP_PORT ?? '19222',
  FARMSLOT_UI_URL: 'http://127.0.0.1/',
};
const cdp = (...args: string[]) =>
  promisify(execFile)(
    process.execPath,
    [path.join(root, 'apps/command-center/scripts/cdp.mjs'), ...args],
    { env: cdpEnv, timeout: 60000 },
  );
let connection: Awaited<ReturnType<typeof connectGateway>> | undefined;
let prices: ReturnType<typeof createServer> | undefined;
const cleanup = cleanupOnExit(async () => {
  const pricingServer = prices;
  const stopped = await Promise.allSettled([
    ...(browserOpen ? [cdp('close', browserRoute)] : []),
    ui?.close(),
    stopProcess(gateway),
    pricingServer?.listening
      ? new Promise<void>((resolve, reject) =>
          pricingServer.close((error) => (error ? reject(error) : resolve())),
        )
      : Promise.resolve(),
  ]);
  connection?.close();
  await rm(fixture, { recursive: true, force: true });
  reaper.done();
  const failures = stopped.filter((row) => row.status === 'rejected');
  if (failures.length)
    throw new AggregateError(
      failures.map((row) => row.reason),
      'Proof cleanup failed',
    );
});
try {
  let requests = 0;
  prices = createServer((request, response) => {
    requests++;
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify({
        data: [
          {
            model_name: 'fixture-priced',
            model_info: {
              input_cost_per_token: 0.000002,
              output_cost_per_token: 0.00001,
              cache_read_input_token_cost: 0.0000002,
              cache_creation_input_token_cost: 0.0000025,
            },
          },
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
  }).listen(0, '127.0.0.1');
  await once(prices, 'listening');
  const address = prices.address();
  assert(address && typeof address === 'object');
  const machine = os.hostname().split('.')[0];
  await writeJson(path.join(fixture, `pool/${machine}.json`), {
    machine,
    host: 'localhost',
    ssh_user: 'fixture',
    project: 'fixture',
    platform: 'cli',
    os: process.platform,
    slots: [{ id: 'fixture-native', repo: fixture, session: 'fixture-native' }],
    env: {
      LITELLM_URL: `http://127.0.0.1:${address.port}`,
      LITELLM_API_KEY: 'synthetic-key',
      FARMSLOT_LITELLM_PRICING_CACHE_DIR: path.join(fixture, 'prices'),
    },
  });
  await writeJson(path.join(fixture, 'projects/fixture/project.json'), {
    name: 'fixture',
    reference_repos: {
      trading_library: { repo_url: 'https://example.invalid/library.git', local_name: 'recipes' },
    },
    command_env: {
      set: { LITELLM_URL: 'http://wrong-project.invalid' },
      domains: {
        trading: { set: { RECIPE_LIBRARY_PATH: 'trading={{trading_library_repo}}' } },
      },
    },
  });
  const now = '2026-01-01T00:00:00Z';
  const receipt = (id: string, role: string, costUsd: number | null): RunnerSessionUsage => ({
    runner: 'pi',
    runnerSessionId: id,
    role,
    source: 'runner-transcript',
    measuredAt: now,
    model: 'fixture-priced',
    totalTokens: 100,
    costUsd,
  });
  const run = (id: string, familyId = id): Run => ({
    id,
    familyId,
    parentRunId: null,
    familyRootTicketOrPr: familyId,
    lane: 'production',
    variant: null,
    flowType: 'dev',
    mode: 'interactive',
    status: 'done',
    project: 'fixture',
    ticketOrPr: id,
    slotId: null,
    branch: 'fixture',
    taskFile: null,
    steps: [],
    metrics: {
      nudgeCount: 0,
      model: 'fixture-priced',
      runner: 'pi',
      runnerSessionId: null,
      runnerSessionPath: null,
    },
    createdAt: now,
    updatedAt: now,
    decisions: [
      {
        id: `${id}-gate`,
        type: 'engine_human_gate',
        title: 'Fixture cost',
        description: '',
        createdAt: now,
        actions: [],
        payload: {
          kind: 'ready',
          prNumber: null,
          repo: null,
          diffStat: { files: 0, additions: 0, deletions: 0 },
          acceptanceCriteria: ['Account for every captured and unavailable session'],
          workerReport: '',
          branch: 'fixture',
          headSha: 'fixture-head',
        },
      },
    ],
  });
  const runs: Run[] = [];
  for (const role of ['review', 'dev']) {
    const entry = run(`missing-${role}`);
    entry.sessionUsage = [
      receipt('priced', role === 'review' ? 'dev' : 'review', 0.25),
      {
        ...receipt('missing', role, null),
        source: 'unavailable',
        totalTokens: null,
        error: 'Fixture node offline',
      },
    ];
    entry.engineState = {
      publishGate: {
        reviews: [
          {
            id: 'pipeline-review-1',
            source: 'pipeline',
            mode: 'cold',
            loopNumber: 1,
            verdict: 'failed',
            unresolvedCount: 0,
            usage: entry.sessionUsage.find((row) => row.role === 'review'),
          },
        ],
      },
    };
    runs.push(entry);
  }
  const earlier = run('warm-earlier', 'warm-family');
  const later = run('warm-later', 'warm-family');
  later.flowType = 'update-branch';
  later.createdAt = '2026-01-02T00:00:00Z';
  for (const [entry, cost] of [
    [earlier, 0.1],
    [later, 0.15],
  ] as const) {
    entry.engineState = {
      publishGate: {
        reviews: [
          {
            id: 'pipeline-review-1',
            source: 'pipeline',
            mode: 'warm',
            loopNumber: 1,
            verdict: 'pass',
            unresolvedCount: 0,
            usage: receipt('shared-conversation', 'review', cost),
          },
        ],
      },
    };
  }
  runs.push(earlier, later);
  const transcript = path.join(fixture, 'native.jsonl');
  await writeFile(
    transcript,
    [
      { type: 'session', id: 'native-conversation' },
      {
        type: 'message',
        id: 'native-answer-1',
        timestamp: '2026-01-01T00:00:05.000Z',
        message: {
          role: 'assistant',
          provider: 'litellm',
          model: 'fixture-priced',
          usage: { input: 4, output: 4, cacheRead: 38195, cacheWrite: 0, cost: { total: 0 } },
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  const { extractNativeAgentSessionUsage } =
    await import('../../../services/gateway/src/runtime/native-session-usage.js');
  const usage = await extractNativeAgentSessionUsage({
    vars: {
      slotId: 'fixture-native',
      remoteRepo: fixture,
      projectName: 'fixture',
      domain: 'trading',
    },
    runner: 'pi',
    runnerSessionId: 'native-conversation',
    runnerSessionPath: transcript,
    nativeSession: {
      sessionId: 'fixture-host',
      ownerPrincipalId: 'fixture-owner',
      executionNodeId: 'local',
    },
  });
  assert.equal(usage.source, 'runner-transcript', usage.error);
  assert.equal(usage.totalTokens, 38203);
  assert.equal(usage.costUsd, 0.007687);
  assert.equal(requests, 1, 'one metadata read from the owning pool, no inference');
  const native = run('native');
  native.sessionUsage = [{ ...usage, role: 'dev' }];
  runs.push(native);

  // Proof of Pi models.json JSONC fallback through real captureRunSessionUsage:
  // seed an unpriced native review whose project/pool have no LiteLLM vars and whose endpoint/key
  // come solely from PI_CODING_AGENT_DIR/models.json, then verify captureRunSessionUsage + run.get.
  const piModelsDir = path.join(fixture, 'pi-models-agent');
  await mkdir(piModelsDir, { recursive: true });
  await writeFile(
    path.join(piModelsDir, 'models.json'),
    [
      '// JSONC models.json fallback proof',
      '{',
      '  "providers": {',
      '    "litellm": {',
      `      "baseUrl": "http://127.0.0.1:${address.port}/v1",`,
      '      "apiKey": "${LITELLM_FALLBACK_KEY}",',
      '    },',
      '  },',
      '}',
    ].join('\n'),
  );
  const modelsTranscript = path.join(fixture, 'native-models-fallback.jsonl');
  await writeFile(
    modelsTranscript,
    [
      { type: 'session', id: 'models-fallback-conversation' },
      {
        type: 'message',
        id: 'models-answer-1',
        timestamp: '2026-01-01T00:00:05.000Z',
        message: {
          role: 'assistant',
          provider: 'litellm',
          model: 'deepseek-v4p1-flash',
          usage: { input: 5800, output: 612, cacheRead: 21046, cacheWrite: 0, cost: { total: 0 } },
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  const expectedModelsCost = Number(
    ((5800 * 0.22 + 612 * 0.66 + 21046 * 0.007) / 1_000_000).toFixed(10),
  );
  const modelsStateDir = path.join(fixture, 'native/workers/fixture-owner/fixture-models-host');
  await mkdir(modelsStateDir, { recursive: true });
  await mkdir(path.join(fixture, 'native/sessions'), { recursive: true });
  await writeFile(
    path.join(fixture, 'native/sessions/fixture-models-host.journal'),
    [
      {
        context: { home: fixture },
        info: {
          id: 'fixture-models-host',
          nativeSessionId: 'models-fallback-conversation',
          ownerPrincipalId: 'fixture-owner',
          executionNodeId: 'local',
          runner: 'pi',
          cwd: fixture,
        },
      },
      {
        commands: [{ leaseId: 'models-lease', commandId: 'models-command' }],
        event: {
          type: 'command.submitted',
          commandId: 'models-command',
          at: '2026-01-01T00:00:00.000Z',
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  const modelsFallbackRun = run('native-models-fallback');
  modelsFallbackRun.project = '';
  modelsFallbackRun.flowType = 'review-pr';
  modelsFallbackRun.transport = 'native';
  modelsFallbackRun.nativeOwnerPrincipalId = 'fixture-owner';
  modelsFallbackRun.metrics.model = 'litellm/deepseek-v4p1-flash';
  modelsFallbackRun.reviewWorkspaceTarget = { machine };
  modelsFallbackRun.reviewWorkspace = {
    workspaceId: modelsFallbackRun.id,
    machine,
    executionNodeId: 'local',
    checkoutPath: fixture,
    taskPath: path.join(fixture, 'task-models'),
    artifactPath: path.join(fixture, 'task-models/artifacts'),
  };
  modelsFallbackRun.agentContexts = [
    {
      id: 'review',
      role: 'review',
      label: 'Review',
      runId: modelsFallbackRun.id,
      slotId: null,
      runner: 'pi',
      runnerSessionId: 'models-fallback-conversation',
      runnerSessionPath: modelsTranscript,
      status: 'complete',
      startedAt: now,
      completedAt: '2026-01-01T00:01:00.000Z',
      nativeSession: {
        sessionId: 'fixture-models-host',
        stateDirectory: modelsStateDir,
        ownerPrincipalId: 'fixture-owner',
        executionNodeId: 'local',
        leaseId: 'models-lease',
        commandId: 'models-command',
        releasedAt: '2026-01-01T00:01:00.000Z',
      },
    },
  ];
  modelsFallbackRun.sessionUsage = [
    {
      runner: 'pi',
      runnerSessionId: 'models-fallback-conversation',
      runnerSessionPath: modelsTranscript,
      role: 'review',
      source: 'unavailable',
      measuredAt: now,
      startedAt: now,
      completedAt: '2026-01-01T00:01:00.000Z',
      nativeSession: modelsFallbackRun.agentContexts[0].nativeSession,
    },
  ];
  runs.push(modelsFallbackRun);
  const slotless = run('native-slotless-review');
  slotless.flowType = 'review-pr';
  slotless.transport = 'native';
  slotless.domain = 'trading';
  slotless.nativeOwnerPrincipalId = 'fixture-owner';
  slotless.reviewWorkspaceTarget = { machine };
  slotless.reviewWorkspace = {
    workspaceId: slotless.id,
    machine,
    executionNodeId: 'local',
    checkoutPath: fixture,
    taskPath: path.join(fixture, 'task'),
    artifactPath: path.join(fixture, 'task/artifacts'),
    support: {
      path: path.join(fixture, 'support'),
      sha256: 'a'.repeat(64),
      sources: [],
      skills: [],
      environment: { RECIPE_LIBRARY_PATH: 'trading={{support}}/libraries/trading' },
    },
  };
  const slotlessStateDir = path.join(fixture, 'native/workers/fixture-owner/fixture-host');
  await mkdir(slotlessStateDir, { recursive: true });
  await mkdir(path.join(fixture, 'native/sessions'), { recursive: true });
  await writeFile(
    path.join(fixture, 'native/sessions/fixture-host.journal'),
    [
      {
        context: { home: fixture },
        info: {
          id: 'fixture-host',
          nativeSessionId: 'native-conversation',
          ownerPrincipalId: 'fixture-owner',
          executionNodeId: 'local',
          runner: 'pi',
          cwd: fixture,
        },
      },
      {
        commands: [{ leaseId: 'fixture-lease', commandId: 'fixture-command' }],
        event: {
          type: 'command.submitted',
          commandId: 'fixture-command',
          at: '2026-01-01T00:00:00.000Z',
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  slotless.agentContexts = [
    {
      id: 'review',
      role: 'review',
      label: 'Review',
      runId: slotless.id,
      slotId: null,
      runner: 'pi',
      runnerSessionId: 'native-conversation',
      runnerSessionPath: transcript,
      status: 'complete',
      startedAt: now,
      completedAt: '2026-01-01T00:01:00.000Z',
      nativeSession: {
        sessionId: 'fixture-host',
        stateDirectory: slotlessStateDir,
        ownerPrincipalId: 'fixture-owner',
        executionNodeId: 'local',
        leaseId: 'fixture-lease',
        commandId: 'fixture-command',
        releasedAt: '2026-01-01T00:01:00.000Z',
      },
    },
  ];
  slotless.sessionUsage = [
    {
      runner: 'pi',
      runnerSessionId: 'native-conversation',
      runnerSessionPath: transcript,
      role: 'review',
      source: 'unavailable',
      measuredAt: now,
      startedAt: now,
      completedAt: '2026-01-01T00:01:00.000Z',
      nativeSession: slotless.agentContexts[0].nativeSession,
    },
  ];
  runs.push(slotless);
  for (const entry of runs) await writeJson(path.join(fixture, 'runs', `${entry.id}.json`), entry);
  const { loadAllRuns, getRun } = await import('../../../services/gateway/src/runs/store.js');
  const { captureRunSessionUsage } =
    await import('../../../services/gateway/src/runtime/agent-session-usage.js');
  await loadAllRuns();
  await captureRunSessionUsage(slotless.id);
  const slotlessUsage = getRun(slotless.id)?.sessionUsage?.[0];
  assert.equal(slotlessUsage?.source, 'runner-transcript', slotlessUsage?.error);
  assert.equal(slotlessUsage.totalTokens, 38203);
  assert.equal(slotlessUsage.costUsd, 0.007687);
  assert.equal(
    requests,
    1,
    'slotless native review reuses the cached pool metadata without inference',
  );

  // Remove pool LiteLLM vars temporarily and capture native-models-fallback through models.json only.
  const poolFile = path.join(fixture, `pool/${machine}.json`);
  const poolWithLiteLlm = await import('node:fs/promises').then((fs) =>
    fs.readFile(poolFile, 'utf8'),
  );
  const previousModelsEnv = {
    LITELLM_URL: process.env.LITELLM_URL,
    LITELLM_BASE_URL: process.env.LITELLM_BASE_URL,
    LITELLM_API_KEY: process.env.LITELLM_API_KEY,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    LITELLM_FALLBACK_KEY: process.env.LITELLM_FALLBACK_KEY,
    FARMSLOT_LITELLM_PRICING_CACHE_DIR: process.env.FARMSLOT_LITELLM_PRICING_CACHE_DIR,
  };
  await writeJson(poolFile, { ...JSON.parse(poolWithLiteLlm), env: {} });
  delete process.env.LITELLM_URL;
  delete process.env.LITELLM_BASE_URL;
  delete process.env.LITELLM_API_KEY;
  process.env.PI_CODING_AGENT_DIR = piModelsDir;
  process.env.LITELLM_FALLBACK_KEY = 'synthetic-models-key';
  process.env.FARMSLOT_LITELLM_PRICING_CACHE_DIR = path.join(fixture, 'prices-models');
  try {
    await captureRunSessionUsage(modelsFallbackRun.id);
  } finally {
    await writeFile(poolFile, poolWithLiteLlm);
    for (const [key, value] of Object.entries(previousModelsEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const modelsFallbackUsage = getRun(modelsFallbackRun.id)?.sessionUsage?.[0];
  assert.equal(modelsFallbackUsage?.source, 'runner-transcript', modelsFallbackUsage?.error);
  assert.equal(modelsFallbackUsage.totalTokens, 27458);
  assert.equal(modelsFallbackUsage.costUsd, expectedModelsCost);
  assert.equal(
    requests,
    2,
    'models.json fallback fetches metadata once without inference after cached pool review',
  );
  const port = await freePort();
  const url = `ws://127.0.0.1:${port}`;
  const credentials = new CredentialStoreWriter(
    new CredentialStoreRuntime({ FARMSLOT_HOME: path.join(fixture, 'home') }),
    true,
  );
  const owner = credentials.createPrincipal(
    { type: 'service', displayName: 'Fixture owner' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    'fixture-owner',
  );
  const token = credentials.issueCredential(owner.id, 'protocol-proof').secret;
  gateway = startWorkspaceProcess(
    { root, evidence, env: { ...env, GATEWAY_HOST: '127.0.0.1', GATEWAY_PORT: String(port) } },
    '@farmslot/gateway',
    'gateway.log',
  );
  reaper.group(gateway.pid);
  connection = await connectGateway({
    url,
    token,
    gateway,
    log: path.join(evidence, 'gateway.log'),
    budgetMs: 60000,
  });
  const results = [];
  for (const entry of runs) {
    const { run: projected } = await connection.call<RunGetResult>('run.get', { runId: entry.id });
    const payload = projected.decisions[0]?.payload;
    assert(payload?.kind === 'ready' && payload.gateSummary);
    const summary = payload.gateSummary.tokens;
    if (entry.id.startsWith('missing-')) {
      assert.equal(summary.familyCostUsd, null);
      assert.match(summary.familyCostReason ?? '', /unpriced or uncaptured/);
      assert.equal(summary.familyTotalTokens, 100);
    } else if (entry.familyId === 'warm-family') {
      assert.equal(summary.reviewRounds?.[0].costScope, 'shared-session');
      assert.equal(summary.reviewRounds?.[0].costUsd, null);
      if (entry.id === earlier.id) assert.equal(summary.familyCostUsd, 0.15);
    } else if (entry.id === modelsFallbackRun.id) {
      assert.equal(summary.familyCostUsd, expectedModelsCost);
      assert.equal(summary.familyTotalTokens, 27458);
    } else assert.equal(summary.familyCostUsd, 0.007687);
    results.push({ runId: entry.id, summary });
  }
  if (process.env.FARMSLOT_COST_PROOF_CDP === '1') {
    const uiPort = await freePort();
    process.env.GATEWAY_PORT = String(port);
    process.env.VITE_PORT = String(uiPort);
    const requireUi = createRequire(path.join(root, 'apps/command-center/ui/package.json'));
    const { createServer: createVite } = await import(requireUi.resolve('vite'));
    ui = await createVite({
      configFile: path.join(root, 'apps/command-center/ui/vite.config.ts'),
      envDir: false,
      server: { host: '127.0.0.1', port: uiPort, strictPort: true },
    });
    await ui.listen();
    const uiUrl = `http://127.0.0.1:${uiPort}/`;
    cdpEnv.FARMSLOT_UI_URL = uiUrl;
    const connect = Buffer.from(JSON.stringify({ url, token })).toString('base64url');
    await cdp('goto', `${uiUrl}#${browserRoute}?connect=${connect}`, '--new');
    browserOpen = true;
    const observed = await cdp(
      'eval',
      browserRoute,
      '--file',
      path.join(root, 'apps/command-center/probes/litellm-family-cost.js'),
    );
    await writeFile(path.join(evidence, 'browser.json'), observed.stdout);
    await cdp(
      'screenshot',
      browserRoute,
      path.join(evidence, 'family-cost.png'),
      '--width',
      '1440',
      '--height',
      '2200',
    );
    assert.equal(
      JSON.parse(observed.stdout).pass,
      true,
      'Browser displays the incomplete family cost reason',
    );
  }
  await writeJson(path.join(evidence, 'accounting.json'), { metadataRequests: requests, results });
  console.log(JSON.stringify({ pass: true, runs: results.length, metadataRequests: requests }));
} finally {
  await cleanup();
}
