import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const scripts = fileURLToPath(new URL('../../scripts/', import.meta.url));

// Every name the sibling launchers strip, so the terminal's inline list cannot drift from them.
const { STRIPPED_SECRET_KEYS } = createRequire(import.meta.url)('../../scripts/secret-env.cjs') as {
  STRIPPED_SECRET_KEYS: readonly string[];
};
const SECRETS = Object.fromEntries(STRIPPED_SECRET_KEYS.map((key) => [key, `secret-${key}`]));
const REVIEW_KEY = 'review-api-key-value';

/**
 * A staged review terminal whose tmux stub records its argv and, like a real
 * server, runs the launcher with the server's own environment, not the helper's.
 */
async function stagedTerminal(t: test.TestContext, tmux: 'runs' | 'fails' | 'corrupts' = 'runs') {
  const root = await mkdtemp(path.join(tmpdir(), 'terminal-env-file-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const staged = path.join(root, 'scripts');
  await cp(scripts, staged, { recursive: true });
  const source = path.join(root, 'source');
  const task = path.join(root, 'task');
  const bin = path.join(root, 'bin');
  for (const directory of [source, task, bin]) await mkdir(directory);
  await writeFile(
    path.join(staged, 'review-filesystem.cjs'),
    `module.exports={sandbox:async()=>({temporaryDirectory:${JSON.stringify(task)},sandbox:{executable:'/usr/bin/env',args:[]}})};`,
  );
  await writeFile(path.join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' '${source}'\n`, {
    mode: 0o700,
  });
  const argvFile = path.join(root, 'tmux-argv.json');
  const modeFile = path.join(root, 'env-mode.txt');
  const serverEnv = {
    PATH: process.env.PATH,
    HOME: root,
    TERM: 'tmux-256color',
    TMUX: 'fixture-server',
    SERVER_ONLY: 'kept',
    FARMSLOT_GATEWAY_TOKEN: 'server-side-token',
    AMBIENT_DROP: 'server-side-drop',
  };
  await writeFile(
    path.join(bin, 'tmux'),
    `#!${process.execPath}
const fs=require('node:fs'),cp=require('node:child_process');const args=process.argv.slice(2);
if(args[0]==='has-session')process.exit(1);
if(args[0]!=='new-session')throw Error('Unexpected terminal operation '+args[0]);
fs.writeFileSync(${JSON.stringify(argvFile)},JSON.stringify({tmux:args,helper:cp.execFileSync('ps',['-ww','-o','args=','-p',String(process.ppid)],{encoding:'utf8'})}));
fs.writeFileSync(${JSON.stringify(modeFile)},(fs.statSync(${JSON.stringify(path.join(task, '.terminal-env.json'))}).mode&0o777).toString(8));
${tmux === 'fails' ? "process.stderr.write('server refused');process.exit(1);" : ''}
${tmux === 'corrupts' ? `fs.writeFileSync(${JSON.stringify(path.join(task, '.terminal-env.json'))},'{not json');` : ''}
const c=args.indexOf('-c');const r=cp.spawnSync('/bin/sh',['-c',args[c+2]],{cwd:args[c+1],env:${JSON.stringify(serverEnv)},stdio:'inherit'});
process.exit(${tmux === 'corrupts' ? '0' : 'r.status??1'});
`,
    { mode: 0o700 },
  );
  const output = path.join(root, 'review-env.txt');
  const result = spawnSync(process.execPath, [path.join(staged, 'review-terminal.cjs')], {
    input: JSON.stringify({
      action: 'launch',
      runner: 'pi',
      model: 'fixture',
      runId: 'fixture',
      workspaceId: 'fixture',
      session: 'fixture',
      cwd: source,
      task,
      runtimeRoots: [],
      environment: { set: { REVIEW_API_KEY: REVIEW_KEY }, unset: ['AMBIENT_DROP'] },
      prompt: 'Review only',
      command: `env > '${output}'`,
    }),
    env: {
      ...process.env,
      ...SECRETS,
      PATH: bin + path.delimiter + process.env.PATH,
      HOME: root,
      AMBIENT_DROP: 'helper-side-drop',
    },
    encoding: 'utf8',
    timeout: 5000,
  });
  return { result, task, argvFile, modeFile, output };
}

test('review terminal argv carries no environment and the review still receives it', async (t) => {
  const { result, task, argvFile, modeFile, output } = await stagedTerminal(t);
  assert.equal(result.status, 0, result.stderr);
  const { tmux: argv, helper }: { tmux: string[]; helper: string } = JSON.parse(
    await readFile(argvFile, 'utf8'),
  );
  assert.equal(argv.includes('-e'), false);
  assert.match(helper, /review-terminal\.cjs/);
  for (const value of [...Object.values(SECRETS), REVIEW_KEY]) {
    assert.equal(
      argv.some((arg) => arg.includes(value)),
      false,
      value,
    );
    assert.equal(helper.includes(value), false, value);
  }
  const environment = Object.fromEntries(
    (await readFile(output, 'utf8'))
      .trimEnd()
      .split('\n')
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
  assert.equal(environment.REVIEW_API_KEY, REVIEW_KEY);
  assert.equal(environment.TMPDIR, task);
  assert.equal(environment.SERVER_ONLY, 'kept');
  assert.equal(environment.TERM, 'tmux-256color');
  assert.equal(environment.TMUX, 'fixture-server');
  for (const key of [...Object.keys(SECRETS), 'AMBIENT_DROP'])
    assert.equal(environment[key], undefined, key);
  assert.equal(await readFile(modeFile, 'utf8'), '600');
  assert.equal((await stat(path.join(task, '.terminal-start.cjs'))).mode & 0o777, 0o600);
  await assert.rejects(stat(path.join(task, '.terminal-env.json')), { code: 'ENOENT' });
});

test('a failed tmux launch removes the review environment file', async (t) => {
  const { result, task, modeFile } = await stagedTerminal(t, 'fails');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /server refused/);
  assert.equal(await readFile(modeFile, 'utf8'), '600');
  await assert.rejects(stat(path.join(task, '.terminal-env.json')), { code: 'ENOENT' });
});

test('a malformed environment file is still deleted and the review does not start', async (t) => {
  // A detached tmux reports success at once; only the launcher can delete the file.
  const { result, task, output } = await stagedTerminal(t, 'corrupts');
  assert.equal(result.status, 0, result.stderr);
  await assert.rejects(stat(path.join(task, '.terminal-env.json')), { code: 'ENOENT' });
  await assert.rejects(stat(output), { code: 'ENOENT' });
});
