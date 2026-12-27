import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { nativeStack, sweepHome, until } from './durability.test-support.js';

const moduleUrl = (name: string) =>
  new URL(`./${name}.${import.meta.url.endsWith('.ts') ? 'ts' : 'js'}`, import.meta.url).href;

/** Only a detached process, as a supervisor is. */
const detachedProcess = `
const { cwd } = setup();
spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', cwd], { detached: true, stdio: 'ignore' });
`;
/** A launched runner, its launcher and its own detached child. */
const runningTurn = `
const { NativeSessionManager } = await import(${JSON.stringify(moduleUrl('manager'))});
const { cwd, root } = setup({ manualTurns: true });
const manager = new NativeSessionManager(root);
const session = await manager.create('owner', { runner: 'codex', cwd });
await manager.send('owner', session.id, 'turn', 'work');
await until(() => existsSync(join(cwd, '.turn-ready')));
`;

for (const { end, start, processes } of [
  { end: 'throw', start: detachedProcess, processes: 1 },
  { end: 'SIGINT', start: detachedProcess, processes: 1 },
  { end: 'SIGTERM', start: detachedProcess, processes: 1 },
  // How the test runner ends a file that ran out of time.
  { end: 'SIGKILL', start: runningTurn, processes: 3 },
] as const)
  test(`no fixture process outlives a test process ended by ${end}`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'abandoned-test-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'abandoned.mts');
    writeFileSync(
      file,
      `import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setup, until } from ${JSON.stringify(moduleUrl('durability.test-support'))};
${start}
process.stdout.write(cwd);
process.stdin.once('data', () => { throw new Error('failed before its teardown'); });
// This process is in a group of its own: it must not outlive the test that started it either.
process.stdin.once('end', () => process.exit(1));
`,
    );
    const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), file], {
      stdio: 'pipe',
      detached: true,
    });
    t.after(() => child.kill('SIGKILL'));
    let home = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (home += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    await until(() => home !== '' || child.exitCode !== null);
    assert.ok(home, `the test process ended early: ${stderr}`);
    t.after(() => {
      sweepHome(home);
      rmSync(home, { recursive: true, force: true });
    });
    // Somebody else's processes that only read a file of the fixture.
    const log = join(home, 'state', 'host.log');
    const bystanders = [
      spawn('tail', ['-F', log], { stdio: 'ignore' }),
      spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', log], { stdio: 'ignore' }),
    ];
    t.after(() => bystanders.forEach((bystander) => bystander.kill('SIGKILL')));
    assert.equal(nativeStack(home).length, processes);
    const exited = once(child, 'exit');
    if (end === 'throw') child.stdin.write('\n');
    else process.kill(-child.pid!, end);
    await exited;
    await until(() => nativeStack(home).length === 0);
    for (const { exitCode, signalCode } of bystanders)
      assert.deepEqual([exitCode, signalCode], [null, null]);
  });
