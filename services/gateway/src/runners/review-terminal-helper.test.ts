import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { execFileArgv } from '../core/exec.js';

import { reviewTerminalHelperCall } from './review-terminal-helper.js';

const scripts = fileURLToPath(
  new URL('../../../../packages/agent-runtime/scripts/', import.meta.url),
);
// Every secret a review terminal must never receive, listed independently of the shared policy.
const SECRETS = {
  CLAUDECODE: 'dummy-nested-session-marker',
  FARMSLOT_NODE_TOKEN: 'dummy-node-token',
  FARMSLOT_GATEWAY_TOKEN: 'dummy-gateway-token',
  FARMSLOT_GATEWAY_PASSWORD: 'dummy-gateway-password',
  METAMASK_FARM_SRP: 'dummy-srp-words',
  METAMASK_FARM_INFURA_PROJECT_ID: 'dummy-infura-id',
};
const REVIEW_KEY_NAME = 'FARMSLOT_PI_ROUTER_KEY';
const REVIEW_KEY = 'dummy-router-key-value';

/**
 * Staged review scripts and a tmux stand-in that records its own argv and, through
 * `ps`, the live helper's real argv, then runs the launcher with its own environment.
 */
async function staged(
  t: test.TestContext,
  retained: 'current' | 'predates-secret-env' = 'current',
) {
  const root = await mkdtemp(path.join(tmpdir(), 'review-helper-argv-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = path.join(root, 'runtime');
  await cp(scripts, runtime, { recursive: true });
  if (retained === 'predates-secret-env') await rm(path.join(runtime, 'secret-env.cjs'));
  const [source, task, bin] = ['source', 'task', 'bin'].map((name) => path.join(root, name));
  for (const directory of [source, task, bin]) await mkdir(directory);
  await writeFile(
    path.join(runtime, 'review-filesystem.cjs'),
    `module.exports={sandbox:async()=>({temporaryDirectory:${JSON.stringify(task)},sandbox:{executable:'/usr/bin/env',args:[]}})};`,
  );
  await writeFile(path.join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' '${source}'\n`, {
    mode: 0o700,
  });
  const recorded = path.join(root, 'argv.json');
  const serverEnv = { PATH: process.env.PATH, HOME: root, TERM: 'tmux-256color' };
  await writeFile(
    path.join(bin, 'tmux'),
    `#!${process.execPath}
const fs=require('node:fs'),cp=require('node:child_process');const args=process.argv.slice(2);
if(args[0]==='has-session')process.exit(1);
if(args[0]!=='new-session')throw Error('Unexpected terminal operation '+args[0]);
const helper=cp.execFileSync('ps',['-ww','-o','args=','-p',String(process.ppid)],{encoding:'utf8'});
fs.writeFileSync(${JSON.stringify(recorded)},JSON.stringify({helper,tmux:args}));
const c=args.indexOf('-c');process.exit(cp.spawnSync('/bin/sh',['-c',args[c+2]],{cwd:args[c+1],env:${JSON.stringify(serverEnv)},stdio:'inherit'}).status??1);
`,
    { mode: 0o700 },
  );
  const identity = {
    runId: 'fixture',
    workspaceId: 'fixture',
    session: 'fixture',
    cwd: source,
    task,
  };
  // An older node ignores `stdin`, so `withStdin: false` runs the helper with stdin closed.
  const run = async (input: Record<string, unknown>, withStdin = true) => {
    const call = await reviewTerminalHelperCall(path.join(runtime, 'review-terminal.cjs'), {
      ...identity,
      runner: 'pi',
      model: 'fixture',
      ...input,
    });
    const result = await execFileArgv([process.execPath, ...call.argv.slice(1)], {
      timeout: 5000,
      env: { ...SECRETS, PATH: bin + path.delimiter + process.env.PATH, HOME: root },
      ...(withStdin && call.stdin !== undefined ? { stdin: call.stdin } : {}),
    });
    assert.equal(result.exitCode, 0, result.stderr);
    return { call, receipt: JSON.parse(result.stdout) };
  };
  return { root, task, recorded, run };
}

async function launch(run: Awaited<ReturnType<typeof staged>>['run'], output: string) {
  return run({
    action: 'launch',
    runtimeRoots: [],
    environment: { set: { [REVIEW_KEY_NAME]: REVIEW_KEY }, unset: [] },
    prompt: 'Review only',
    command: `env > '${output}'`,
  });
}

test('a launch passes its environment on stdin, never on the helper or tmux argv', async (t) => {
  const { root, task, recorded, run } = await staged(t);
  const output = path.join(root, 'review-env.txt');
  const { call } = await launch(run, output);
  assert.ok(call.stdin?.includes(REVIEW_KEY));
  const { helper, tmux } = JSON.parse(await readFile(recorded, 'utf8')) as {
    helper: string;
    tmux: string[];
  };
  assert.match(helper, /review-terminal\.cjs/);
  assert.equal(tmux.includes('-e'), false);
  // The helper argv holds the control code, whose strip list names secret keys; no value
  // crosses either argv, nor the review environment's own key.
  for (const value of [REVIEW_KEY_NAME, REVIEW_KEY, ...Object.values(SECRETS)])
    for (const [boundary, text] of [
      ['helper', helper],
      ['tmux', tmux.join(' ')],
    ])
      assert.equal(text.includes(value), false, `${boundary} argv exposes ${value}`);
  for (const name of Object.keys(SECRETS))
    assert.equal(tmux.join(' ').includes(name), false, `tmux argv exposes ${name}`);
  const environment = await readFile(output, 'utf8');
  assert.match(environment, new RegExp(`^${REVIEW_KEY_NAME}=${REVIEW_KEY}$`, 'm'));
  for (const value of Object.values(SECRETS)) assert.equal(environment.includes(value), false);
  await assert.rejects(stat(path.join(task, '.terminal-env.json')), { code: 'ENOENT' });
});

test('stop and inspect still work on a node that predates exec stdin', async (t) => {
  const { task, run } = await staged(t);
  const inspected = await run({ action: 'inspect' }, false);
  assert.equal(inspected.call.stdin, undefined);
  assert.deepEqual(inspected.receipt, { exists: false });
  const stopped = await run({ action: 'stop' }, false);
  assert.equal(stopped.call.stdin, undefined);
  assert.deepEqual(stopped.receipt, { stopped: true });
  assert.equal(await readFile(path.join(task, '.terminal-cancelled'), 'utf8'), 'fixture');
});

test('a retained runtime that predates secret-env.cjs still launches without secrets and stops', async (t) => {
  const { root, task, run } = await staged(t, 'predates-secret-env');
  const output = path.join(root, 'review-env.txt');
  await launch(run, output);
  const environment = await readFile(output, 'utf8');
  assert.match(environment, new RegExp(`^${REVIEW_KEY_NAME}=${REVIEW_KEY}$`, 'm'));
  for (const name of Object.keys(SECRETS))
    assert.doesNotMatch(environment, new RegExp(`^${name}=`, 'm'), `review receives ${name}`);
  const stopped = await run({ action: 'stop' }, false);
  assert.deepEqual(stopped.receipt, { stopped: true });
  assert.equal(await readFile(path.join(task, '.terminal-cancelled'), 'utf8'), 'fixture');
});
