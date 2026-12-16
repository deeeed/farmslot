import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { execFileArgv } from '../core/exec.js';

import { reviewTerminalHelperArgv } from './review-terminal-helper.js';

const scripts = fileURLToPath(
  new URL('../../../../packages/agent-runtime/scripts/', import.meta.url),
);
const SECRETS = {
  FARMSLOT_NODE_TOKEN: 'dummy-node-token',
  FARMSLOT_GATEWAY_TOKEN: 'dummy-gateway-token',
  FARMSLOT_GATEWAY_PASSWORD: 'dummy-gateway-password',
  METAMASK_FARM_SRP: 'dummy-srp-words',
  METAMASK_FARM_INFURA_PROJECT_ID: 'dummy-infura-id',
};
const REVIEW_KEY_NAME = 'FARMSLOT_PI_ROUTER_KEY';
const REVIEW_KEY = 'dummy-router-key-value';

test('neither the gateway-to-helper nor the helper-to-tmux argv carries the review environment', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'review-helper-argv-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const staged = path.join(root, 'runtime/scripts');
  await cp(scripts, staged, { recursive: true });
  const source = path.join(root, 'source');
  const task = path.join(root, 'task');
  const bin = path.join(root, 'bin');
  for (const directory of [source, task, bin]) await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(staged, 'review-filesystem.cjs'),
    `module.exports={sandbox:async()=>({temporaryDirectory:${JSON.stringify(task)},sandbox:{executable:'/usr/bin/env',args:[]}})};`,
  );
  await writeFile(path.join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' '${source}'\n`, {
    mode: 0o700,
  });
  // A tmux stand-in: records its own argv and, through `ps`, the live helper's real
  // argv, then runs the launcher with a server environment of its own.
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
  const output = path.join(root, 'review-env.txt');
  const argv = await reviewTerminalHelperArgv(path.join(staged, 'review-terminal.cjs'));
  const result = await execFileArgv([process.execPath, ...argv.slice(1)], {
    timeout: 5000,
    env: { ...SECRETS, PATH: bin + path.delimiter + process.env.PATH, HOME: root },
    stdin: JSON.stringify({
      action: 'launch',
      runner: 'pi',
      model: 'fixture',
      runId: 'fixture',
      workspaceId: 'fixture',
      session: 'fixture',
      cwd: source,
      task,
      runtimeRoots: [],
      environment: { set: { [REVIEW_KEY_NAME]: REVIEW_KEY }, unset: [] },
      prompt: 'Review only',
      command: `env > '${output}'`,
    }),
  });
  assert.equal(result.exitCode, 0, result.stderr);
  const { helper, tmux } = JSON.parse(await readFile(recorded, 'utf8')) as {
    helper: string;
    tmux: string[];
  };
  assert.match(helper, /review-terminal\.cjs/);
  assert.equal(tmux.includes('-e'), false);
  // The helper argv holds the gateway's control code, whose strip list names the secret
  // keys. No value crosses either argv, and neither does the review environment's own key.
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
  for (const [name, value] of Object.entries(SECRETS)) {
    assert.doesNotMatch(environment, new RegExp(`^${name}=`, 'm'));
    assert.equal(environment.includes(value), false);
  }
  await assert.rejects(stat(path.join(task, '.terminal-env.json')), { code: 'ENOENT' });
});
