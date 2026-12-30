import assert from 'node:assert/strict';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test, type TestContext } from 'node:test';

import {
  retainTaskExecution,
  verifyTaskExecutionProvenanceAsync,
} from '../../../../../packages/agent-runtime/src/task-init/execution-provenance.js';
import type { SlotVars } from '../../core/config.js';

// A real pin and the runtime's real receipt check, run by a real node process. Only the hosted
// verification is called in process: it is the same verifier without the CLI around it.
const verified: string[] = [];
const hosted = await import('../../tasks/hosted-task-init.js');
mock.module('../../tasks/hosted-task-init.js', {
  namedExports: {
    ...hosted,
    verifyHostedTaskOnSlot: async (_vars: SlotVars, taskDir: string) => {
      verified.push(taskDir);
      await verifyTaskExecutionProvenanceAsync(taskDir, null);
    },
  },
});
const scripts = await import('../../tasks/agent-runtime-script.js');
let olderRuntime: string | undefined;
mock.module('../../tasks/agent-runtime-script.js', {
  namedExports: {
    ...scripts,
    agentRuntimeScriptForSlot: async (
      ...args: Parameters<typeof scripts.agentRuntimeScriptForSlot>
    ) => olderRuntime ?? scripts.agentRuntimeScriptForSlot(...args),
  },
});
const { makeVars } = await import('../../runners/test-fixtures.js');
const { admitRetainedTask } = await import('./retained-task.js');

async function retainedTask(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'retained-task-'));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = path.join(root, 'home');
  olderRuntime = undefined;
  verified.length = 0;
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  });
  const cli = path.join(root, 'cli');
  const template = path.join(root, 'template');
  const taskDir = path.join(root, 'task');
  for (const directory of [cli, template, taskDir]) mkdirSync(directory);
  writeFileSync(
    path.join(cli, 'package.json'),
    JSON.stringify({ name: '@farmslot/cli', version: '1.0.0' }),
  );
  writeFileSync(path.join(cli, 'entry.cjs'), 'process.exit(0);\n');
  writeFileSync(path.join(template, 'worker.md'), 'Approved template\n');
  const receipt = await retainTaskExecution(taskDir, {
    executable: path.join(cli, 'entry.cjs'),
    packageRoot: cli,
    distributionRoot: cli,
    bindingIdentity: null,
    inputs: [template],
    selectedConfiguration: '{"identity":null}',
  });
  const steps: string[] = [];
  const admit = (atLaunch = true, directory = taskDir) =>
    admitRetainedTask(
      makeVars({ remoteRepo: root, host: 'localhost', machineEnv: {} }),
      directory,
      atLaunch,
      (_name, detail) => steps.push(detail),
    );
  return { root, taskDir, receipt, steps, admit };
}

test('a native dispatch checks the receipt first and still owes the full verification', async (t) => {
  const f = await retainedTask(t);
  const owed = await f.admit();
  assert.deepEqual(verified, []);
  assert.match(f.steps[0]!, /receipt checked; its pin is verified before the worker starts/);
  assert.ok(owed);
  await owed();
  assert.deepEqual(verified, [f.taskDir]);
});

test('bytes tampered with in the pin are refused by the verification the launch owes', async (t) => {
  const f = await retainedTask(t);
  const retained = f.receipt.retainedInputs.find((entry) => entry.source.endsWith('/template'));
  const file = path.join(retained!.path, 'worker.md');
  chmodSync(file, 0o644);
  writeFileSync(file, 'Tampered template\n');
  const owed = await f.admit();
  assert.ok(owed, 'the receipt check never claims the bytes are good');
  await assert.rejects(owed(), { code: 'TASK_INPUT_CHANGED' });
});

for (const [name, change, code] of [
  [
    'an edited receipt',
    (f: Awaited<ReturnType<typeof retainedTask>>) => {
      const file = path.join(f.taskDir, 'artifacts/harness-provenance.json');
      const receipt = JSON.parse(readFileSync(file, 'utf8'));
      receipt.entrySha256 = '0'.repeat(64);
      writeFileSync(file, JSON.stringify(receipt));
    },
    'TASK_PROVENANCE_INVALID',
  ],
  [
    'a released pin',
    (f: Awaited<ReturnType<typeof retainedTask>>) =>
      renameSync(f.receipt.pin, path.join(f.root, 'released')),
    'TASK_PIN_RELEASED',
  ],
] as const)
  test(`${name} is refused before dispatch acts on the task`, async (t) => {
    const f = await retainedTask(t);
    change(f);
    await assert.rejects(f.admit(), { code });
    assert.deepEqual(verified, [f.taskDir]);
    assert.deepEqual(f.steps, []);
  });

test('a receipt copied from another task is refused before dispatch acts on it', async (t) => {
  const f = await retainedTask(t);
  const copy = path.join(f.root, 'copy');
  cpSync(f.taskDir, copy, { recursive: true });
  await assert.rejects(f.admit(true, copy), { code: 'TASK_PROVENANCE_RELOCATED' });
  assert.deepEqual(f.steps, []);
});

test('any other launch, and a slot runtime without the receipt check, verify in full now', async (t) => {
  const f = await retainedTask(t);
  assert.equal(await f.admit(false), undefined);
  olderRuntime = path.join(f.root, 'older/scripts/task-init-cli.mjs');
  mkdirSync(path.join(f.root, 'older/dist'), { recursive: true });
  writeFileSync(path.join(f.root, 'older/package.json'), '{"type":"module"}');
  writeFileSync(path.join(f.root, 'older/dist/index.js'), 'export const older = true;\n');
  assert.equal(await f.admit(), undefined);
  assert.deepEqual(verified, [f.taskDir, f.taskDir]);
});
