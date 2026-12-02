import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import '../runtime/mock-pty.test-support.js';

import type { ProjectVars } from '../core/config.js';
import { makeVars } from '../runners/test-fixtures.js';

let returnedSession = 'conversation';
const slotReads: string[] = [];
const config = await import('../core/config.js');
let poolEnvironment: Record<string, string> = {};
const poolReads: string[] = [];
let projectJson: ProjectVars['projectJson'] = {
  command_env: { set: { LITELLM_URL: 'http://project.invalid' } },
};
mock.module('../core/config.js', {
  namedExports: {
    ...config,
    loadMachinePool: async (machine: string) => {
      poolReads.push(machine);
      return { env: poolEnvironment };
    },
    loadSlotVars: async (slotId: string) => {
      slotReads.push(slotId);
      return makeVars({ slotId, projectName: 'fixture' });
    },
    loadProjectVars: async () => ({
      projectName: 'fixture',
      runtimeDir: '.agent',
      artifactDir: '.task',
      projectJson,
    }),
  },
});

const calls: Array<{ owner: string; node: string; argv: string[] }> = [];
mock.module('../runners/native/node.js', {
  namedExports: {
    execNativeNodeArgv: async (owner: string, node: string, argv: string[]) => {
      calls.push({ owner, node, argv });
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify([
          {
            key: 'review',
            runnerSessionId: returnedSession,
            sessionPath: '/owned/transcript.jsonl',
            output:
              'model=recorded-model\nturns=2\ninput_tokens=10\noutput_tokens=20\ntotal_tokens=30\ncache_read=4\ncost_usd=0.1',
          },
        ]),
      };
    },
  },
});
const { extractNativeAgentSessionUsage, nativeRunUsageWindow } =
  await import('./native-session-usage.js');

test('native run accounting keeps the earliest conversation launch through retries', async () => {
  const { makeRun } = await import('../run-completion/test-fixtures.js');
  const run = makeRun({ id: 'queued-run', createdAt: '2026-01-01T00:00:00Z' });
  run.sessionUsage = [
    {
      runner: 'claude',
      runnerSessionId: 'conversation',
      startedAt: '2026-01-02T00:00:00Z',
      usageLeaseIds: ['first-lease'],
      measuredAt: '2026-01-02T00:01:00Z',
      source: 'runner-transcript',
    },
  ];
  assert.deepEqual(
    nativeRunUsageWindow(run, {
      runner: 'claude',
      runnerSessionId: 'conversation',
      startedAt: '2026-01-02T00:02:00Z',
      usageLeaseIds: ['retry-lease'],
    }),
    {
      startedAt: '2026-01-02T00:00:00Z',
      completedAt: undefined,
      nativeLeaseIds: ['retry-lease', 'first-lease'],
    },
  );
  assert.throws(
    () => nativeRunUsageWindow(run, { runner: 'claude', runnerSessionId: 'different' }),
    /no recorded task lease boundary/,
  );
});

test('native accounting follows the recorded reviewer owner/node rather than the producing slot', async () => {
  for (const runner of ['claude', 'codex', 'antigravity']) {
    const result = await extractNativeAgentSessionUsage({
      vars: { ...makeVars(), machine: 'producing-node' },
      runner,
      runnerSessionId: 'conversation',
      nativeSession: {
        sessionId: 'host',
        executionNodeId: 'reviewer-node',
        ownerPrincipalId: 'review-owner',
        leaseId: 'lease',
        commandId: 'command',
      },
    });
    assert.equal(result.source, 'runner-transcript');
    assert.equal(result.totalTokens, 30);
    assert.equal(result.runnerSessionId, 'conversation');
    assert.equal(calls.at(-1)?.node, 'reviewer-node');
    assert.equal(calls.at(-1)?.owner, 'review-owner');
    assert.equal(JSON.parse(calls.at(-1)!.argv.at(-2)!)[0].runner, runner);
    assert.equal(
      JSON.parse(calls.at(-1)!.argv.at(-2)!)[0].provider,
      { claude: 'claude-jsonl', codex: 'codex-jsonl', antigravity: 'native-journal' }[runner],
    );
  }
  returnedSession = 'foreign-conversation';
  const failed = await extractNativeAgentSessionUsage({
    vars: makeVars(),
    runner: 'claude',
    runnerSessionId: 'conversation',
    nativeSession: {
      sessionId: 'host',
      executionNodeId: 'reviewer-node',
      ownerPrincipalId: 'review-owner',
      leaseId: 'lease',
      commandId: 'command',
    },
  });
  assert.equal(failed.source, 'unavailable');
  assert.equal(failed.totalTokens, undefined);
  assert.match(failed.error ?? '', /identity changed/);
});

test('native accounting prices through the owning pool environment without sending credentials to the node', async (t) => {
  returnedSession = 'conversation';
  const directory = await (await import('node:fs/promises')).mkdtemp('/tmp/native-pricing-');
  t.after(() =>
    import('node:fs/promises').then((fs) => fs.rm(directory, { recursive: true, force: true })),
  );
  poolEnvironment = {
    LITELLM_URL: 'http://owning-pool.invalid',
    LITELLM_API_KEY: 'synthetic-key',
    FARMSLOT_LITELLM_PRICING_CACHE_DIR: directory,
  };
  t.after(() => {
    poolEnvironment = {};
  });
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    urls.push(String(input));
    return Response.json({
      data: [{ model_name: 'fixture', model_info: { input_cost_per_token: 0.000002 } }],
    });
  });
  const usage = await extractNativeAgentSessionUsage({
    vars: {
      ...makeVars(),
      machine: 'producing-node',
      machineEnv: { LITELLM_URL: 'http://wrong.invalid' },
      projectName: 'fixture',
    },
    runner: 'pi',
    runnerSessionId: 'conversation',
    nativeSession: { sessionId: 'host', ownerPrincipalId: 'owner', executionNodeId: 'owning-node' },
  });
  assert.equal(usage.source, 'runner-transcript');
  assert.equal(poolReads.at(-1), 'owning-node');
  assert.deepEqual(urls, ['http://owning-pool.invalid/v1/model/info']);
  const request = JSON.parse(calls.at(-1)!.argv.at(-2)!)[0];
  assert.equal(request.liteLlmPrices[0][1].input, 2);
  assert.ok(!calls.at(-1)!.argv.join(' ').includes('synthetic-key'));
});

for (const runner of ['pi', 'claude', 'codex']) {
  test(`native ${runner} accounting expands unrelated domain placeholders before reading usage`, async (t) => {
    returnedSession = 'conversation';
    const previousProject = projectJson;
    projectJson = {
      reference_repos: {
        trading_library: { repo_url: 'https://example.invalid/library.git', local_name: 'recipes' },
      },
      vars: { library_label: '{{domain}}-{{slot_id}}' },
      command_env: {
        unset: ['LITELLM_URL', 'LITELLM_BASE_URL', 'LITELLM_API_KEY'],
        domains: {
          trading: {
            set: {
              RECIPE_LIBRARY_PATH: 'trading={{trading_library_repo}}',
              LIBRARY_CONTEXT: '{{library_label}}:{{runtime_dir}}:{{repo}}:{{port}}',
            },
          },
        },
      },
    };
    t.after(() => {
      projectJson = previousProject;
    });
    const before = calls.length;
    const usage = await extractNativeAgentSessionUsage({
      vars: makeVars({ projectName: 'fixture', domain: 'trading' }),
      runner,
      runnerSessionId: 'conversation',
      nativeSession: {
        sessionId: 'host',
        ownerPrincipalId: 'owner',
        executionNodeId: 'owning-node',
      },
    });
    assert.equal(usage.source, 'runner-transcript', usage.error);
    assert.equal(usage.totalTokens, 30);
    assert.equal(usage.costUsd, 0.1);
    assert.equal(calls.length, before + 1);
    const minimalUsage = await extractNativeAgentSessionUsage({
      vars: { slotId: 'retained-slot', remoteRepo: '', projectName: 'fixture', domain: 'trading' },
      runner,
      runnerSessionId: 'conversation',
      nativeSession: {
        sessionId: 'host',
        ownerPrincipalId: 'owner',
        executionNodeId: 'owning-node',
      },
    });
    assert.equal(minimalUsage.source, 'runner-transcript', minimalUsage.error);
    assert.equal(minimalUsage.totalTokens, 30);
    assert.equal(minimalUsage.costUsd, 0.1);
    assert.equal(slotReads.at(-1), 'retained-slot');
  });
}

test('retained native accounting with literal domain settings does not require a registered slot', async (t) => {
  returnedSession = 'conversation';
  const previousProject = projectJson;
  projectJson = {
    command_env: {
      unset: ['LITELLM_URL', 'LITELLM_BASE_URL', 'LITELLM_API_KEY'],
      domains: { trading: { set: { RECIPE_LIBRARY_PATH: 'trading=/frozen/library' } } },
    },
  };
  t.after(() => {
    projectJson = previousProject;
  });
  const before = slotReads.length;
  const usage = await extractNativeAgentSessionUsage({
    vars: { slotId: 'removed-slot', remoteRepo: '', projectName: 'fixture', domain: 'trading' },
    runner: 'pi',
    runnerSessionId: 'conversation',
    nativeSession: { sessionId: 'host', ownerPrincipalId: 'owner', executionNodeId: 'owning-node' },
  });
  assert.equal(usage.source, 'runner-transcript', usage.error);
  assert.equal(usage.totalTokens, 30);
  assert.equal(slotReads.length, before);
});

test('local native accounting passes local module path without PATH and prices Pi via models.json fallback', async (t) => {
  const { mkdir, mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = await mkdtemp(path.join(os.tmpdir(), 'native-local-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const piDir = path.join(root, '.pi', 'agent');
  const cacheDir = path.join(root, 'cache');
  const stateDir = path.join(root, 'native', 'workers', 'owner', 'host-local');
  const sessionsDir = path.join(root, 'native', 'sessions');
  await mkdir(piDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(sessionsDir, { recursive: true });
  await writeFile(
    path.join(piDir, 'models.json'),
    JSON.stringify({
      providers: {
        litellm: {
          baseUrl: 'https://litellm-local-models.invalid/v1',
          apiKey: '$LITELLM_API_KEY',
        },
      },
    }),
  );
  await writeFile(
    path.join(sessionsDir, 'host-local.journal'),
    JSON.stringify({
      context: { home: root },
      info: {
        id: 'host-local',
        nativeSessionId: 'local-pi-session',
        ownerPrincipalId: 'owner',
        executionNodeId: 'local',
        runner: 'pi',
        cwd: root,
      },
    }) + '\n',
  );
  const transcript = path.join(root, 'pi-local-review.jsonl');
  await writeFile(
    transcript,
    [
      { type: 'session', id: 'local-pi-session', cwd: root },
      {
        type: 'message',
        id: 'm1',
        timestamp: '2026-12-02T05:40:09.000Z',
        message: {
          role: 'assistant',
          provider: 'litellm',
          model: 'deepseek-v4p1-flash',
          usage: {
            input: 9765,
            output: 133,
            cacheRead: 16682,
            cacheWrite: 0,
            cost: { total: 0, totalFromProvider: false },
          },
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  const previousProject = projectJson;
  const previousEnv = { ...process.env };
  projectJson = {};
  delete process.env.LITELLM_URL;
  delete process.env.LITELLM_BASE_URL;
  process.env.LITELLM_API_KEY = 'local-fallback-key';
  process.env.PI_CODING_AGENT_DIR = piDir;
  process.env.FARMSLOT_LITELLM_PRICING_CACHE_DIR = cacheDir;
  // Empty PATH proves local native accounting never relies on PATH/farmslot.
  process.env.PATH = '';
  t.after(() => {
    projectJson = previousProject;
    process.env = previousEnv;
  });
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    assert.equal(String(input), 'https://litellm-local-models.invalid/v1/model/info');
    return Response.json({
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
    });
  });
  const usage = await extractNativeAgentSessionUsage({
    vars: { slotId: 'local-slot', remoteRepo: root, projectName: 'fixture' },
    runner: 'pi',
    runnerSessionId: 'local-pi-session',
    runnerSessionPath: transcript,
    nativeSession: {
      sessionId: 'host-local',
      ownerPrincipalId: 'owner',
      executionNodeId: 'local',
      stateDirectory: stateDir,
    },
  });
  assert.equal(usage.source, 'runner-transcript', usage.error);
  assert.equal(usage.totalTokens, 26580);
  const expected = (9765 * 0.22 + 133 * 0.66 + 16682 * 0.007) / 1_000_000;
  assert.ok(usage.costUsd != null && Math.abs(usage.costUsd - expected) < 1e-10);
});

test('native accounting honors explicit LITELLM_API_KEY unset and preserves verified quotes when no rates load', async (t) => {
  const { mkdir, mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = await mkdtemp(path.join(os.tmpdir(), 'native-unset-key-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const piDir = path.join(root, '.pi', 'agent');
  const stateDir = path.join(root, 'native', 'workers', 'owner', 'host-unset');
  const sessionsDir = path.join(root, 'native', 'sessions');
  await mkdir(piDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(sessionsDir, { recursive: true });
  // models.json holds a literal key for the exact pool endpoint; explicit LITELLM_API_KEY unset must block it.
  await writeFile(
    path.join(piDir, 'models.json'),
    JSON.stringify({
      providers: {
        litellm: {
          baseUrl: 'https://unset-key-endpoint.invalid/v1',
          apiKey: 'sk-models-literal',
        },
      },
    }),
  );
  await writeFile(
    path.join(sessionsDir, 'host-unset.journal'),
    JSON.stringify({
      context: { home: root },
      info: {
        id: 'host-unset',
        nativeSessionId: 'local-quoted-pi',
        ownerPrincipalId: 'owner',
        executionNodeId: 'local',
        runner: 'pi',
        cwd: root,
      },
    }) + '\n',
  );
  const transcript = path.join(root, 'pi-quoted.jsonl');
  await writeFile(
    transcript,
    [
      { type: 'session', id: 'local-quoted-pi', cwd: root },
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
        id: 'm1',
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
  const previousProject = projectJson;
  const previousPool = poolEnvironment;
  const previousEnv = { ...process.env };
  projectJson = { command_env: { unset: ['LITELLM_API_KEY'] } };
  poolEnvironment = { LITELLM_URL: 'https://unset-key-endpoint.invalid/v1' };
  process.env.PI_CODING_AGENT_DIR = piDir;
  process.env.LITELLM_API_KEY = 'sk-ambient-process-key';
  t.after(() => {
    projectJson = previousProject;
    poolEnvironment = previousPool;
    process.env = previousEnv;
  });
  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls++;
    return Response.json({ data: [] });
  });

  // Remote request omits liteLlmPrices when no rates load (does not send empty []).
  const before = calls.length;
  await extractNativeAgentSessionUsage({
    vars: { slotId: 'unset-slot', remoteRepo: root, projectName: 'fixture' },
    runner: 'pi',
    runnerSessionId: 'conversation',
    nativeSession: { sessionId: 'host', ownerPrincipalId: 'owner', executionNodeId: 'owning-node' },
  });
  assert.equal(calls.length, before + 1);
  const remoteRequest = JSON.parse(calls.at(-1)!.argv.at(-2)!)[0];
  assert.equal(Object.hasOwn(remoteRequest, 'liteLlmPrices'), false);
  assert.equal(
    fetchCalls,
    0,
    'explicit LITELLM_API_KEY unset must not query models.json literal key',
  );

  // Local native accounting preserves the verified farmslot-model-request quote when no gateway rates load.
  const localUsage = await extractNativeAgentSessionUsage({
    vars: { slotId: 'unset-slot', remoteRepo: root, projectName: 'fixture' },
    runner: 'pi',
    runnerSessionId: 'local-quoted-pi',
    runnerSessionPath: transcript,
    nativeSession: {
      sessionId: 'host-unset',
      ownerPrincipalId: 'owner',
      executionNodeId: 'local',
      stateDirectory: stateDir,
    },
  });
  assert.equal(localUsage.source, 'runner-transcript', localUsage.error);
  assert.ok(localUsage.costUsd != null && Math.abs(localUsage.costUsd - 0.000286) < 1e-10);
  assert.equal(fetchCalls, 0);
});
