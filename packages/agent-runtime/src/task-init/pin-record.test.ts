import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { retainTaskExecution, verifyTaskExecutionProvenance } from './execution-provenance.js';

const PROVIDER_FILES = 12;

/** A real pin whose entries are old enough to be recorded, and a count of its content reads. */
async function pinnedTask(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'task-pin-record-')));
  const previous = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = path.join(root, 'home');
  t.after(() => {
    if (previous === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const distributionRoot = path.join(root, 'installed');
  const executable = path.join(distributionRoot, 'farmslot.mjs');
  const provider = path.join(root, 'provider');
  fs.mkdirSync(distributionRoot);
  fs.mkdirSync(path.join(provider, 'lib'), { recursive: true });
  fs.writeFileSync(executable, 'console.log(1);\n');
  fs.writeFileSync(
    path.join(distributionRoot, 'package.json'),
    JSON.stringify({ name: '@farmslot/cli', version: '1.0.0' }),
  );
  for (let index = 0; index < PROVIDER_FILES; index += 1)
    fs.writeFileSync(path.join(provider, 'lib', `${index}.mjs`), `export default ${index};\n`);
  fs.symlinkSync('lib/1.mjs', path.join(provider, 'entry.mjs'));
  const taskDir = path.join(root, 'task');
  const receipt = retainTaskExecution(taskDir, {
    executable,
    packageRoot: distributionRoot,
    distributionRoot,
    bindingIdentity: null,
    inputs: [provider],
    selectedConfiguration: '{"identity":null}',
  });
  const lib = path.join(receipt.retainedInputs[1]!.path, 'lib');
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]).startsWith(lib)) reads += 1;
    return read(...args);
  });
  const verify = (reuseContentCheck: boolean): number => {
    reads = 0;
    assert.deepEqual(verifyTaskExecutionProvenance(taskDir, null, { reuseContentCheck }), receipt);
    return reads;
  };
  const refuses = (code = 'TASK_INPUT_CHANGED'): void =>
    void assert.throws(
      () => verifyTaskExecutionProvenance(taskDir, null, { reuseContentCheck: true }),
      { code },
    );
  await delay(150); // Older than the 100 ms tick, so the next full check is recorded.
  const record = path.join(
    path.dirname(receipt.pin),
    '.verified',
    path.basename(receipt.pin),
    'content',
  );
  return { root, taskDir, receipt, lib, record, verify, refuses };
}

test('an unchanged pin is read once, then again only when the caller asks for every byte', async (t) => {
  const { verify, record } = await pinnedTask(t);
  assert.equal(verify(true), PROVIDER_FILES, 'no record: a full check');
  assert.equal(verify(true), 0, 'recorded: no pinned content read');
  assert.equal(verify(false), PROVIDER_FILES, 'the default ignores the record');
  // Another version's record, or a damaged one, is a full check that replaces it.
  fs.writeFileSync(record, 'other');
  assert.equal(verify(true), PROVIDER_FILES);
  assert.equal(verify(true), 0);
  assert.deepEqual(fs.readdirSync(path.dirname(record)), ['content']);
});

const tampering: Record<string, (lib: string) => void> = {
  'same-size edit with its times restored': (lib) => {
    const file = path.join(lib, '3.mjs');
    const { atime, mtime } = fs.statSync(file);
    fs.writeFileSync(file, 'export default 9;\n');
    fs.utimesSync(file, atime, mtime);
  },
  'file replaced by rename with its times restored': (lib) => {
    const file = path.join(lib, '3.mjs');
    const { atime, mtime } = fs.statSync(file);
    fs.writeFileSync(`${file}.new`, 'export default 9;\n');
    fs.utimesSync(`${file}.new`, atime, mtime);
    fs.renameSync(`${file}.new`, file);
  },
  'added file': (lib) => fs.writeFileSync(path.join(lib, 'added.mjs'), ''),
  'removed file': (lib) => fs.unlinkSync(path.join(lib, '3.mjs')),
  'executable bit': (lib) => fs.chmodSync(path.join(lib, '3.mjs'), 0o755),
  'retargeted link': (lib) => {
    fs.unlinkSync(path.join(lib, '../entry.mjs'));
    fs.symlinkSync('lib/2.mjs', path.join(lib, '../entry.mjs'));
  },
};
for (const [name, tamper] of Object.entries(tampering))
  test(`a recorded pin refuses: ${name}`, async (t) => {
    const { lib, verify, refuses } = await pinnedTask(t);
    verify(true);
    assert.equal(verify(true), 0);
    tamper(lib);
    refuses();
    refuses(); // A refusal records nothing.
  });

test('the task-owned selection is read on every check', async (t) => {
  const { taskDir, verify, refuses } = await pinnedTask(t);
  verify(true);
  fs.writeFileSync(path.join(taskDir, 'inputs/recipe-binding.json'), '{"identity":false}');
  refuses();
});

test('a copied task directory cannot use the record', async (t) => {
  const { root, taskDir, verify } = await pinnedTask(t);
  verify(true);
  const copy = path.join(root, 'copy');
  fs.cpSync(taskDir, copy, { recursive: true });
  assert.throws(() => verifyTaskExecutionProvenance(copy, null, { reuseContentCheck: true }), {
    code: 'TASK_PROVENANCE_RELOCATED',
  });
});

test('a byte-identical touch costs one full check and is recorded again', async (t) => {
  const { lib, verify } = await pinnedTask(t);
  verify(true);
  fs.linkSync(path.join(lib, '3.mjs'), path.join(lib, '../../../../shared-entry'));
  assert.equal(verify(true), PROVIDER_FILES);
  await delay(150);
  assert.equal(verify(true), PROVIDER_FILES);
  assert.equal(verify(true), 0);
});

test('a pin that changes as the check starts is not recorded', async (t) => {
  const { lib, record, verify } = await pinnedTask(t);
  // The check reads the store's clock through a probe file; change an entry right after it.
  const utimes = fs.utimesSync;
  const probe = t.mock.method(fs, 'utimesSync', (...args: Parameters<typeof fs.utimesSync>) => {
    utimes(...args);
    fs.chmodSync(path.join(lib, '3.mjs'), 0o600);
  });
  verify(true);
  assert.equal(probe.mock.callCount(), 1);
  assert.equal(fs.existsSync(record), false);
});

test('a store that refuses records still verifies, reading every byte', async (t) => {
  const { receipt, verify } = await pinnedTask(t);
  fs.writeFileSync(path.join(path.dirname(receipt.pin), '.verified'), 'not a directory');
  assert.equal(verify(true), PROVIDER_FILES);
  assert.equal(verify(true), PROVIDER_FILES);
});
