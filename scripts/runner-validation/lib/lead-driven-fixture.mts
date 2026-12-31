// Fixture and CLI client of the lead-driven run proof (gateway/lead-driven-run.mts).
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, copyFile, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { hostname, userInfo } from 'node:os';
import path from 'node:path';

import type { GatewayConnection } from '../../../packages/cli/src/gateway-client.js';
import type { Run } from '../../../packages/protocol/src/index.js';

import { installCheckoutCli, linkCheckout, writeJson as json } from './isolated-stack.mjs';

export const git = (cwd: string, ...argv: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Proof', '-c', 'user.email=proof@example.invalid', '-C', cwd, ...argv],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
/** The caller's environment without its own tmux and Farmslot identity, on the proof's runner. */
export function proofEnv(paths: {
  tmuxDir: string;
  claudeHome: string;
  runnerLog: string;
  runner: string;
}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (/^(TMUX(_PANE)?$|TSX_TSCONFIG_PATH$|FARMSLOT_)/.test(key)) delete env[key];
  return {
    ...env,
    TMUX_TMPDIR: paths.tmuxDir,
    CLAUDE_CONFIG_DIR: paths.claudeHome,
    LEAD_DRIVEN_LOG: paths.runnerLog,
    PATH: `${path.dirname(paths.runner)}${path.delimiter}${process.env.PATH}`,
  };
}

/** Callbacks and the run monitor are what the proof is about, on its own pool only. */
export const leadDrivenGatewayEnv = (fixture: string, statusFile: string): NodeJS.ProcessEnv => ({
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_DISABLE_ORCHESTRATION: '0',
  FARMSLOT_TEST_STATUS_FILE: statusFile,
  FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'test-automation',
  FARMSLOT_NATIVE_STATE_DIR: path.join(fixture, 'native'),
});

/** The private tmux server of the autonomous run; it outlives its socket directory unless stopped. */
export function proofTmuxServer(tmuxDir: string) {
  const socket = path.join(tmuxDir, `tmux-${userInfo().uid}`, 'default');
  const stopArgv = ['tmux', '-S', socket, 'kill-server'];
  return {
    stopArgv,
    stop: async () => {
      // A proof that failed before the autonomous launch never started the server.
      if (existsSync(socket)) execFileSync(stopArgv[0]!, stopArgv.slice(1), { stdio: 'pipe' });
    },
  };
}

export const checkoutOf = (fixture: string, slot: string) => path.join(fixture, 'repos', slot);

/** The throwaway checkouts, project pack and pool the proof runs on. Returns the CLI to install. */
export async function writeLeadDrivenFixture(paths: {
  root: string;
  fixture: string;
  runner: string;
  runnerLog: string;
  claudeHome: string;
  remote: string;
  statusFile: string;
  slots: string[];
}): Promise<string> {
  const { root, fixture, runner, runnerLog, claudeHome, remote, statusFile, slots } = paths;
  await linkCheckout(root, fixture, 'Isolated lead-driven run validation');
  await mkdir(path.dirname(runner), { recursive: true });
  await copyFile(
    path.join(root, 'scripts/runner-validation/fixtures/lead-driven-claude.cjs'),
    runner,
  );
  await chmod(runner, 0o755);
  // The proof never asks GitHub anything.
  await writeFile(path.join(path.dirname(runner), 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const seed = path.join(fixture, 'seed');
  await mkdir(seed);
  git(seed, 'init', '-q', '-b', 'main');
  await writeFile(path.join(seed, 'app.txt'), 'hello\n');
  await writeFile(path.join(seed, 'package.json'), '{"name":"proof"}\n');
  await writeFile(path.join(seed, '.gitignore'), '.agent/\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'seed');
  git(fixture, 'clone', '-q', '--bare', seed, remote);
  for (const slot of slots) git(fixture, 'clone', '-q', remote, checkoutOf(fixture, slot));
  const project = path.join(fixture, 'projects', 'proof');
  await json(path.join(project, 'project.json'), {
    name: 'proof',
    repo_url: remote,
    default_branch: 'main',
    runtime_dir: '.agent',
    task_dir_name: '.task',
    hooks: { post_merge_install: 'true' },
    execution_templates: {
      sources: [],
      defaults: [
        { when: { flow: 'dev', runMode: 'autonomous' }, templateId: 'dev/default' },
        { when: { flow: 'dev', runMode: 'interactive' }, templateId: 'dev/interactive' },
      ],
    },
    command_env: { set: { CLAUDE_CONFIG_DIR: claudeHome, LEAD_DRIVEN_LOG: runnerLog } },
    // An autonomous dev run must prove itself; a lead-driven run must not have to.
    worker_terminal: { acceptance: { require: true } },
  });
  await cp(
    path.join(root, 'projects/farmslot-farm/templates/prompts'),
    path.join(project, 'templates', 'prompts'),
    { recursive: true },
  );
  await mkdir(path.join(project, 'templates', 'worker'), { recursive: true });
  await writeFile(
    path.join(project, 'templates', 'worker', 'review.md'),
    '# Review\n\n## Checklist\n\n- [ ] 1. Read the diff and write the findings\n',
  );
  for (const name of ['dev.md', 'dev-interactive.md'])
    await writeFile(
      path.join(project, 'templates', 'worker', name),
      '---\nchecklist: none\n---\n\n# {{TICKET_ID}}\n\nRun `{{TASK_DIR}}/mark start`, then wait for the lead.\n\n## Checklist\n\n- [ ] Do what the lead asks\n\nRun `{{TASK_DIR}}/mark complete --mark-last` when told to.\n',
    );
  const common = { machine: hostname(), project: 'proof', platform: 'cli', enabled: true };
  await json(path.join(fixture, 'pool', 'proof-host.json'), {
    schema_version: 2,
    machine: hostname(),
    host: 'localhost',
    ssh_user: userInfo().username,
    os: process.platform,
    claude_path: runner,
    project: 'proof',
    platform: 'cli',
    slots: slots.map((id) => ({
      id,
      project: 'proof',
      platform: 'cli',
      repo: checkoutOf(fixture, id),
      session: `ldr-${id}`,
      enabled: true,
      mode: 'dispatch',
      resources: {},
    })),
  });
  await json(statusFile, {
    checked_at: new Date().toISOString(),
    slots: slots.map((slot) => ({
      slot,
      ...common,
      lifecycle: 'ready',
      phase: 'idle',
      agent: 'idle',
      branch: 'main',
      current_run_id: null,
    })),
  });
  return installCheckoutCli(root, fixture);
}

type Refused = (argv: string[], expected: RegExp, extra?: NodeJS.ProcessEnv) => Promise<string>;

/** The checkout-local CLI in JSON mode: one call that must pass, one that must be refused. */
export function proofCli(root: string, cliArgv: string[], cliEnv: NodeJS.ProcessEnv) {
  const cli = (
    argv: string[],
    extra: NodeJS.ProcessEnv = {},
  ): Promise<{ ok: boolean; data: any; error: string }> =>
    new Promise((resolve) =>
      execFile(
        process.execPath,
        [...cliArgv, '--json', ...argv],
        { cwd: root, encoding: 'utf8', timeout: 90_000, env: { ...cliEnv, ...extra } },
        (error, stdout, stderr) => {
          const raw = `${stdout}${stderr}`;
          if (error) return resolve({ ok: false, data: undefined, error: raw });
          const parsed = JSON.parse(stdout);
          resolve({ ok: parsed.status === 'ok', data: parsed.data, error: raw });
        },
      ),
    );
  const must = async (argv: string[], extra?: NodeJS.ProcessEnv) => {
    const result = await cli(argv, extra);
    assert(result.ok, `${argv.slice(0, 3).join(' ')}: ${result.error}`);
    return result.data;
  };
  const refused: Refused = async (argv, expected, extra) => {
    const result = await cli(argv, extra);
    assert(!result.ok, `${argv.join(' ')} was accepted`);
    assert.match(result.error, expected);
    return result.error.match(expected)![0];
  };
  return { cli, must, refused };
}

/** An autonomous worker takes no messages by run, and `run review` and `run close` refuse its run. */
export async function proveAutonomousRefusals(proof: {
  connection: GatewayConnection;
  until: (runId: string, label: string, ready: (run: Run) => boolean) => Promise<Run>;
  refused: Refused;
  asLead: NodeJS.ProcessEnv;
}) {
  const { connection, until, refused, asLead } = proof;
  const { run: autonomous } = await connection.call<{ run: Run }>('run.create', {
    flowType: 'dev',
    mode: 'autonomous',
    transport: 'native',
    project: 'proof',
    slotId: 'auto-1',
    runner: 'claude',
    model: 'sonnet',
    ticketOrPr: 'example/proof#1',
    ticketData: {
      source: 'manual',
      title: 'Autonomous',
      description: 'Stays autonomous.',
      acceptanceCriteria: [],
      affectedArea: '',
      stepsToReproduce: [],
      screenshots: [],
      labels: [],
    },
  });
  const autoRun = await until(autonomous.id, 'the autonomous worker', (run) =>
    Boolean(run.agentContexts?.some((context) => context.nativeSession?.acceptedAt)),
  );
  const denied = /is not lead-driven/;
  const autoSession = autoRun.agentContexts!.find(
    (context) => context.nativeSession,
  )!.nativeSession!;
  const refusals = {
    steer: await refused(
      ['chat', 'steer', '--run', autonomous.id, '--message', 'x'],
      denied,
      asLead,
    ),
    send: await refused(
      ['chat', 'send', '--run', autonomous.id, '--queue', '--message', 'x'],
      denied,
      asLead,
    ),
    read: await refused(['chat', 'read', '--run', autonomous.id], denied, asLead),
    review: await refused(['run', 'review', autonomous.id], denied, asLead),
    close: await refused(['run', 'close', autonomous.id, '--discard'], denied, asLead),
    direct: await connection
      .call('native.session.send', {
        sessionId: autoSession.sessionId,
        executionNodeId: autoSession.executionNodeId,
        commandId: 'direct',
        text: 'x',
      })
      .then(
        () => assert.fail('a direct send to an autonomous worker was accepted'),
        (error: Error) => error.message,
      ),
  };
  await connection.call('run.cancel', { runId: autonomous.id });
  return refusals;
}

/** The error with the gateway's last lines, without the token. */
export async function proofFailure(error: unknown, logFile: string, token: string) {
  const log = existsSync(logFile) ? await readFile(logFile, 'utf8') : '';
  const details = (token ? log.replaceAll(token, '[redacted]') : log)
    .split('\n')
    .slice(-40)
    .join('\n');
  return new Error(`${error instanceof Error ? error.stack : String(error)}\n${details}`, {
    cause: error,
  });
}

/** Keeps the stack up for a browser until `<evidence>/release-<phase>` exists. */
export async function holdForBrowser(
  stack: {
    evidence: string;
    home: string;
    url: string;
    token: string;
    runId: string;
    phase: 'open' | 'closed';
  },
  onPoke?: () => Promise<unknown>,
): Promise<void> {
  const { evidence, home, url, token, runId, phase } = stack;
  await mkdir(home, { recursive: true });
  // Signs a browser in through cdp.mjs `login`; the file goes away with the fixture.
  await json(path.join(home, 'gateways.json'), {
    gateways: { proof: { url: `${url}/ws`, authMode: 'token', secret: token } },
  });
  await json(path.join(evidence, `hold-${phase}.json`), { url, runId, home });
  const release = path.join(evidence, `release-${phase}`);
  console.log(`Holding on ${url}; release with: touch ${release}`);
  let poked = !onPoke;
  while (!existsSync(release)) {
    if (!poked && existsSync(path.join(evidence, 'poke'))) {
      poked = true;
      await onPoke?.();
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
