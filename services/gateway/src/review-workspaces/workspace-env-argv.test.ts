import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { workspaceGitFixture } from './workspace-git.test-support.js';
import { REVIEW_WORKSPACE_SCRIPT } from './workspace-node.js';

/**
 * Runs the real allocator with a secret in its environment. A `git` wrapper records, from inside
 * the supervised fetch, the secret it received and whether any live process argv shows it.
 */
function canaryAllocator(
  t: { after: (fn: () => void | Promise<void>) => void },
  options: { block?: boolean; script?: string } = {},
) {
  // Hooks run in registration order: stop the processes before the fixture deletes their files.
  let stopProcesses = async () => {};
  t.after(() => stopProcesses());
  const f = workspaceGitFixture(t);
  const canary = `canary-${randomUUID()}`;
  const bin = path.join(f.directory, 'bin');
  const seen = path.join(f.directory, 'seen.json');
  mkdirSync(bin);
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  writeFileSync(
    path.join(bin, 'git'),
    `#!${process.execPath}
const fs=require('node:fs'),{spawnSync,execFileSync}=require('node:child_process');
const args=process.argv.slice(2);
if(args.includes('fetch')){
 const processes=execFileSync('ps',['-axww','-o','pid=,args='],{encoding:'utf8',maxBuffer:16*1024*1024});
 fs.writeFileSync(${JSON.stringify(`${seen}.tmp`)},JSON.stringify({secret:process.env.REVIEW_CANARY,pid:process.pid,supervisor:process.ppid,
  leaked:processes.includes(process.env.REVIEW_CANARY),
  listed:processes.split('\\n').some(row=>Number(row.trim().split(' ')[0])===process.ppid&&row.includes(' -e '))}));
 fs.renameSync(${JSON.stringify(`${seen}.tmp`)},${JSON.stringify(seen)});
 if(${options.block === true})Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,60000);
}
process.exit(spawnSync(${JSON.stringify(realGit)},args,{stdio:'inherit'}).status??1);
`,
    { mode: 0o755 },
  );
  const child = spawn(
    process.execPath,
    [
      '-e',
      options.script ?? REVIEW_WORKSPACE_SCRIPT,
      JSON.stringify({ root: f.root, identity: f.identity, action: 'allocate' }),
    ],
    {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, REVIEW_CANARY: canary },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  stopProcesses = async () => {
    child.kill('SIGKILL');
    // The supervisor leads its own process group, which outlives a killed allocator.
    if (existsSync(seen)) {
      try {
        process.kill(-observed().supervisor, 'SIGKILL');
      } catch (error) {
        // ESRCH: the group already stopped, which is the expected outcome.
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
      }
    }
    await closed;
  };
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  child.stdout.resume();
  const closed = new Promise<{ code: number | null; stderr: string }>((resolve) =>
    child.once('close', (code) => resolve({ code, stderr })),
  );
  const observed = (): {
    secret?: string;
    pid: number;
    supervisor: number;
    leaked: boolean;
    listed: boolean;
  } => JSON.parse(readFileSync(seen, 'utf8'));
  return { f, canary, seen, closed, observed };
}

function filesContaining(root: string, text: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => readFileSync(file).includes(text));
}

test('supervised Git receives its environment without any process argv or saved file showing it', async (t) => {
  const { f, canary, closed, observed } = canaryAllocator(t);
  const result = await closed;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(readFileSync(path.join(f.workspace, 'source', 'source.txt'), 'utf8'), 'head\n');
  const { secret, leaked, listed } = observed();
  assert.equal(secret, canary);
  assert.equal(listed, true, 'the process listing covers the live supervisor');
  assert.equal(leaked, false);
  assert.deepEqual(filesContaining(f.root, canary), []);
});

test('cancelling a supervised Git command still stops its process group', async (t) => {
  const { f, seen, closed, observed } = canaryAllocator(t, { block: true });
  const deadline = Date.now() + 20_000;
  while (!existsSync(seen)) {
    assert.ok(Date.now() < deadline, 'Git never reached its fetch');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const { pid, supervisor } = observed();
  assert.deepEqual(f.execute('cancel'), { state: 'cancelled' });
  const result = await closed;
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /Workspace operation was cancelled/);
  for (const stopped of [pid, -supervisor])
    assert.throws(() => process.kill(stopped, 0), { code: 'ESRCH' });
});

test('an unconfirmed supervisor never receives the environment or starts Git', async (t) => {
  const script = REVIEW_WORKSPACE_SCRIPT.replace("process.send('ready')", "process.send('other')");
  assert.notEqual(script, REVIEW_WORKSPACE_SCRIPT);
  const { f, seen, closed } = canaryAllocator(t, { script });
  const result = await closed;
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /Git supervisor identity is unconfirmed/);
  assert.equal(existsSync(seen), false);
  assert.equal(existsSync(path.join(f.workspace, 'source')), false);
});
