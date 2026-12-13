#!/usr/bin/env tsx
// Live proof that a checkout move under a running gateway no longer stops a launch.
//
// An isolated gateway (its own root, pool, projects, runs, home and private tmux server) starts,
// then its checkout moves the way a pull or branch switch moves it: one runner support file
// changes and the Pi helper disappears. A dev run on a local slot is then created through
// run.create with the installed `pi` CLI. The launch must pass the Pi auth check, the launch
// preflight and the hook install, and Pi must send its prompt to the model: a synthetic
// OpenAI-compatible server in this process. No provider inference, no operator slots or sessions.
//
// Run: TSX_TSCONFIG_PATH=$PWD/services/gateway/tsconfig.json node --import tsx scripts/runner-validation/gateway/checkout-move-launch.mts [evidence-dir]
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  cleanupOnExit,
  type IsolatedStackParts,
  linkCheckout,
  poll,
  startIsolatedStack,
  startReaper,
  stopProcess,
  writeJson as json,
} from '../lib/isolated-stack.mjs';
import type { Run } from '../../../packages/protocol/src/index.js';
import { runnerRuntimeDir } from '../../lib/runner-runtime.cjs';
import {
  RUNNER_OBSERVABILITY_SOURCE_FILES,
  verifySupportBundle,
} from '../../lib/runner-observability-bundle.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const evidence = path.resolve(root, process.argv[2] ?? `temp/checkout-move-launch/${Date.now()}`);
await mkdir(evidence, { recursive: true });
// The node resolves the checkout's real path (macOS /var is /private/var); the pool names it.
const fixture = await realpath(await mkdtemp(path.join(tmpdir(), 'checkout-move-launch-')));
// Every tmux call here, the gateway's and the node's reach only this proof's private server.
const tmuxDir = await mkdtemp('/tmp/cml-');
const machine = 'checkout-move-local';
const slotId = 'checkout-move-slot';
const session = path.basename(fixture);
const repo = path.join(fixture, 'repo');
const agentDir = path.join(fixture, 'pi-agent');
const title = 'checkout move launch proof';
// Only these are inherited: no key, profile or provider choice of the operator's reaches the
// gateway. `codex-lb` without its key refuses every model helper and has no native CLI fallback.
const inherited = ['PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR'];
const baseEnv: NodeJS.ProcessEnv = {
  ...Object.fromEntries(inherited.map((name) => [name, process.env[name]])),
  TSX_TSCONFIG_PATH: process.env.TSX_TSCONFIG_PATH,
  HOME: path.join(fixture, 'user-home'),
  TMUX_TMPDIR: tmuxDir,
  COPILOT_PROVIDER: 'codex-lb',
  // `yarn workspace` loads the checkout's `.env.yarn` over these values; `?` allows an absent file.
  YARN_INJECT_ENVIRONMENT_FILES: path.join(fixture, 'no-yarn-env?'),
};
// Named by socket: once its directory is gone, TMUX_TMPDIR falls back to the operator's server.
const privateSocket = path.join(tmuxDir, `tmux-${userInfo().uid}`, 'default');
const killTmux = ['-S', privateSocket, 'kill-server'];
// A cancelled recipe SIGKILLs this process within a second; the reaper then stops what it owned.
const reaper = startReaper();
reaper.path(fixture);
reaper.path(tmuxDir);
reaper.command(['tmux', ...killTmux], baseEnv);
const parts: IsolatedStackParts = {};
let run: Run | undefined;
const cleanupErrors: unknown[] = [];
// Every owned resource is attempted, on the normal path and when the recipe is cancelled.
const cleanup = cleanupOnExit(async () => {
  const attempt = (step: () => Promise<unknown>) =>
    step().catch((error: unknown) => cleanupErrors.push(error));
  const { connection } = parts;
  if (connection && run && !['done', 'failed', 'cancelled'].includes(run.status)) {
    const { id } = run;
    await attempt(() =>
      connection.call('run.cancel', { runId: id, reason: 'checkout move fixture cleanup' }),
    );
  }
  connection?.close();
  model.closeAllConnections();
  model.close();
  await attempt(() => stopProcess(parts.gateway));
  // The proof's own tmux server under its private TMUX_TMPDIR; no other server is touched.
  spawnSync('tmux', killTmux, { stdio: 'ignore', env: baseEnv });
  // A helper the gateway started can still write to the private home for a moment as it exits.
  await attempt(() =>
    rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
  );
  await attempt(() => rm(tmuxDir, { recursive: true, force: true }));
  reaper.done();
});

const tmux = (...args: string[]) =>
  execFileSync('tmux', args, { encoding: 'utf8', env: baseEnv }).trim();

await linkCheckout(root, fixture, 'Isolated checkout move fixture');
// The hosted task CLI is looked up in the home, and only an installed snapshot can pin a task.
const cli = '.local/bin/farmslot';
await mkdir(path.dirname(path.join(fixture, 'user-home', cli)), { recursive: true });
await symlink(path.join(homedir(), cli), path.join(fixture, 'user-home', cli));
await linkCheckout(root, repo, 'Isolated checkout move slot');
await symlink(path.join(fixture, 'projects'), path.join(repo, 'projects'));
const project = path.join(fixture, 'projects/checkout-move');
await mkdir(path.join(project, 'templates/prompts'), { recursive: true });
await writeFile(
  path.join(project, 'templates/prompts/worker-dispatch.md'),
  'Read {{TASK_FILE}} and run the configured command.\n',
);
await mkdir(path.join(project, 'templates/worker'), { recursive: true });
await writeFile(
  path.join(project, 'templates/worker/dev.md'),
  '# Worker: dev\n\n- [ ] Run the configured command.\n',
);
await json(path.join(project, 'project.json'), {
  name: 'checkout-move',
  repo_url: root,
  paths: { runtime_dir: '.agent', artifact_dir: '.task' },
  execution_templates: { sources: [] },
  ci: { local_check: 'true' },
  monitoring: { poll_interval_min: 0.02, total_timeout_min: 10 },
});
// The model the launched Pi talks to: the first request is the launch reaching it.
const prompts: string[] = [];
const model = createServer((request, response) => {
  if (request.url !== '/v1/chat/completions') {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ data: [{ id: 'fixture' }] }));
    return;
  }
  let text = '';
  request.on('data', (chunk) => (text += chunk));
  request.on('end', () => {
    prompts.push(text);
    const chunk = {
      id: 'synthetic',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fixture',
      choices: [
        { index: 0, delta: { role: 'assistant', content: 'fixture-ok' }, finish_reason: 'stop' },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
}).listen(0, '127.0.0.1');
await once(model, 'listening');
const address = model.address();
assert(address && typeof address === 'object');
const baseUrl = `http://127.0.0.1:${address.port}/v1`;
await json(path.join(agentDir, 'models.json'), {
  providers: {
    litellm: {
      baseUrl,
      api: 'openai-completions',
      apiKey: 'synthetic-key',
      models: [{ id: 'fixture', contextWindow: 65536, maxTokens: 1024 }],
    },
  },
});
await json(path.join(fixture, 'pool/checkout-move.json'), {
  machine,
  host: 'localhost',
  ssh_user: process.env.USER ?? 'operator',
  project: 'checkout-move',
  platform: 'cli',
  os: process.platform,
  pi_path: execFileSync('which', ['pi'], { encoding: 'utf8' }).trim(),
  env: {
    PATH: process.env.PATH,
    PI_CODING_AGENT_DIR: agentDir,
    LITELLM_URL: baseUrl,
    LITELLM_API_KEY: 'synthetic-key',
    FARMSLOT_PI_OLLAMA: '0',
  },
  slots: [{ id: slotId, enabled: true, repo, session, resources: {} }],
});
await json(path.join(fixture, '.farm-status.json'), {
  checked_at: new Date().toISOString(),
  slots: [
    {
      slot: slotId,
      machine,
      project: 'checkout-move',
      platform: 'cli',
      repo,
      session,
      lifecycle: 'ready',
      phase: null,
      agent: 'idle',
      enabled: true,
      health: { ssh: 'LOCAL', device: '-', devserver: 'OK', fixtures: '-' },
    },
  ],
});

let failure: unknown;
let result: Record<string, unknown> | undefined;
try {
  tmux('new-session', '-d', '-s', session, '-c', repo);
  const { connection: gw } = await startIsolatedStack(
    { root, evidence, env: baseEnv, fixture, reaper },
    parts,
  );

  const atStart = (await verifySupportBundle(fixture, undefined, RUNNER_OBSERVABILITY_SOURCE_FILES))
    .hash;
  // The move: what a pull (changed file) and an older branch (missing file) do to the checkout.
  await appendFile(path.join(fixture, 'scripts/runners/hook-progress.mjs'), '\n// pulled\n');
  await rm(path.join(fixture, 'scripts/runners/pi-farmslot-providers.mjs'));

  run = (
    await gw.call<{ run: Run }>('run.create', {
      project: 'checkout-move',
      flowType: 'dev',
      mode: 'interactive',
      ticketOrPr: title,
      initialContext: 'Checkout move validation run. Makes no changes.',
      slotId,
      runner: 'pi',
      model: 'litellm/fixture',
      skipPrepare: true,
      completionPolicy: 'artifact-only',
    })
  ).run;
  const runId = run.id;
  await poll(
    'the launched Pi to reach the model',
    async () => {
      run = (await gw.call<{ run: Run }>('run.get', { runId })).run;
      const dispatch = run.steps.find((step) => step.name === 'dispatch');
      if (
        ['done', 'failed', 'blocked', 'cancelled'].includes(run.status) ||
        dispatch?.status === 'failed'
      )
        throw new Error(
          `Dispatch did not survive the move (${run.status}): ${run.error ?? dispatch?.detail}`,
        );
      return prompts.length > 0 ? true : undefined;
    },
    120_000,
  );
  await json(path.join(evidence, 'run.json'), run);
  await json(
    path.join(evidence, 'model-requests.json'),
    prompts.map((text) => JSON.parse(text)),
  );
  assert.match(prompts[0]!, /Run the configured command/, 'the model received the worker task');
  const installed = JSON.parse(
    await readFile(
      path.join(runnerRuntimeDir(repo, '.agent'), '.observability/install.json'),
      'utf8',
    ),
  ) as { bundleHash: string };
  assert.equal(installed.bundleHash, atStart, 'the hooks are the ones the gateway started with');
  assert.equal(run.summary, title, 'the run summary is the fallback, not a model answer');
  result = {
    pass: true,
    evidence,
    runId,
    bundleHash: atStart,
    modelRequests: prompts.length,
  };
  await json(path.join(evidence, 'result.json'), result);
} catch (error) {
  failure = error;
  await json(path.join(evidence, 'failure.json'), { error: String(error), fixture });
} finally {
  await cleanup();
  if (cleanupErrors.length > 0)
    failure = new AggregateError(
      [...(failure ? [failure] : []), ...cleanupErrors],
      'Cleanup failed',
    );
}
if (failure) throw failure;
console.log(JSON.stringify(result));
