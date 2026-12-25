import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { retainTaskExecution, verifyTaskExecutionProvenance } from './execution-provenance.js';

const PROVIDER_FILES = 12;

/** Whole seconds, so utimes restores them exactly. */
const PINNED_AT = 1_700_000_000;

/** Same size and mtime, different content: only ctime can tell. */
function rewriteQuietly(file: string): void {
  const before = fs.statSync(file, { bigint: true });
  fs.writeFileSync(file, '#'.repeat(Number(before.size)));
  fs.utimesSync(file, PINNED_AT, PINNED_AT);
  const after = fs.statSync(file, { bigint: true });
  assert.deepEqual(
    [after.ino, after.size, after.mtimeNs],
    [before.ino, before.size, before.mtimeNs],
  );
}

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
  for (const name of fs.readdirSync(lib)) fs.utimesSync(path.join(lib, name), PINNED_AT, PINNED_AT);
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
  const record = path.join(receipt.pin, '.content-check');
  return { root, taskDir, receipt, lib, record, verify, refuses };
}

test('an unchanged pin is read once, then again only when the caller asks for every byte', async (t) => {
  const { receipt, verify, record } = await pinnedTask(t);
  assert.equal(verify(true), PROVIDER_FILES, 'no record: a full check');
  assert.equal(verify(true), 0, 'recorded: no pinned content read');
  assert.equal(verify(false), PROVIDER_FILES, 'the default ignores the record');
  // Another version's record, or a damaged one, is a full check that replaces it.
  fs.writeFileSync(record, 'other');
  assert.equal(verify(true), PROVIDER_FILES);
  assert.equal(verify(true), 0);
  assert.deepEqual(fs.readdirSync(receipt.pin), [
    '.content-check',
    'cli',
    'inputs',
    'provenance.json',
  ]);
});

const tampering: Record<string, (lib: string) => void> = {
  'same-size edit with its times restored': (lib) => rewriteQuietly(path.join(lib, '3.mjs')),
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
  // As the pin sharing pass does: a hard link changes nothing but the link count and ctime.
  fs.linkSync(path.join(lib, '3.mjs'), path.join(lib, '../../../../shared-entry'));
  await delay(150);
  assert.equal(verify(true), PROVIDER_FILES);
  assert.equal(verify(true), 0);
});

test('a pin that changed within the last clock tick is not recorded', async (t) => {
  const { lib, record, verify } = await pinnedTask(t);
  // The check reads the store's clock through its record; change an entry right after that.
  const futimes = fs.futimesSync;
  const probe = t.mock.method(fs, 'futimesSync', (...args: Parameters<typeof fs.futimesSync>) => {
    futimes(...args);
    fs.chmodSync(path.join(lib, '3.mjs'), 0o600);
  });
  verify(true);
  assert.equal(probe.mock.callCount(), 1);
  assert.equal(fs.readFileSync(record, 'utf8'), '');
});

test('a write behind a running check is refused by the next one', async (t) => {
  const { lib, record, verify, refuses } = await pinnedTask(t);
  const early = path.join(lib, '0.mjs');
  const late = path.join(lib, '9.mjs');
  const read = fs.readFileSync;
  // Reading the last file is after the first one was fingerprinted and read.
  const spy = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    const bytes = read(...args);
    if (args[0] === late) rewriteQuietly(early);
    return bytes;
  });
  verify(true);
  spy.mock.restore();
  assert.notEqual(fs.readFileSync(record, 'utf8'), '', 'the check itself saw only good bytes');
  refuses();
});

test('a write between the stat and the read of one file is refused at once', async (t) => {
  const { lib, record, refuses } = await pinnedTask(t);
  const file = path.join(lib, '3.mjs');
  const lstat = fs.lstatSync;
  const spy = t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof fs.lstatSync>) => {
    const stat = lstat(...args);
    if (args[0] === file) rewriteQuietly(file);
    return stat;
  });
  refuses();
  assert.ok(spy.mock.callCount() > 0);
  assert.equal(fs.readFileSync(record, 'utf8'), '');
});

test('a record that a crash cut short is never accepted', async (t) => {
  const { record, verify } = await pinnedTask(t);
  verify(true);
  for (const length of [63, 0]) {
    fs.truncateSync(record, length);
    assert.equal(verify(true), PROVIDER_FILES, `${length} bytes on disk`);
    assert.equal(verify(true), 0);
  }
});

test('a refused check records nothing, whichever check refused', async (t) => {
  const { taskDir, receipt, record, verify, refuses } = await pinnedTask(t);
  const selection = path.join(taskDir, 'inputs/recipe-binding.json');
  const good = fs.readFileSync(selection);
  fs.writeFileSync(selection, `${good} `);
  refuses();
  assert.equal(fs.readFileSync(record, 'utf8'), '');
  fs.writeFileSync(selection, good);
  // The digests are fine, but the package names another version by the time it is read.
  const manifest = path.join(receipt.source.packageRoot, 'package.json');
  const parse = JSON.parse;
  const spy = t.mock.method(JSON, 'parse', (text: string) =>
    text === fs.readFileSync(manifest, 'utf8')
      ? { name: '@farmslot/cli', version: '2' }
      : parse(text),
  );
  refuses('TASK_EXECUTABLE_CHANGED');
  spy.mock.restore();
  assert.equal(fs.readFileSync(record, 'utf8'), '');
  assert.equal(verify(true), PROVIDER_FILES);
  assert.equal(verify(true), 0);
});

const outsideRetainedTrees: Record<string, (pin: string) => void> = {
  'a file added at the pin root': (pin) => fs.writeFileSync(path.join(pin, 'extra'), ''),
  'the mode of the pin root': (pin) => fs.chmodSync(pin, 0o750),
  'the mode of a directory above the inputs': (pin) =>
    fs.chmodSync(path.join(pin, 'inputs'), 0o750),
  'the times of the producer manifest': (pin) =>
    fs.utimesSync(path.join(pin, 'provenance.json'), PINNED_AT, PINNED_AT),
  'an entry the digests ignore': (pin) => fs.mkdirSync(path.join(pin, 'cli/.git')),
};
for (const [name, change] of Object.entries(outsideRetainedTrees))
  test(`every byte is read again after a change to ${name}`, async (t) => {
    const { receipt, verify } = await pinnedTask(t);
    verify(true);
    assert.equal(verify(true), 0);
    change(receipt.pin);
    await delay(150);
    assert.equal(verify(true), PROVIDER_FILES);
    assert.equal(verify(true), 0);
  });

/** Take away or give back write access to every directory of a pin, and to its record. */
function setWritable(pin: string, writable: boolean): void {
  const chmod = (dir: string): void => {
    fs.chmodSync(dir, writable ? 0o700 : 0o500);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }))
      if (entry.isDirectory()) chmod(path.join(dir, entry.name));
  };
  chmod(pin);
  fs.chmodSync(path.join(pin, '.content-check'), writable ? 0o600 : 0o400);
}
const rootIgnoresModes = process.getuid?.() === 0;

test(
  'an unwritable record is still used, but never made or refreshed',
  { skip: rootIgnoresModes },
  async (t) => {
    const { receipt, lib, verify } = await pinnedTask(t);
    setWritable(receipt.pin, false);
    // Registered hooks run in order, and the first one removes the fixture.
    try {
      await delay(150);
      assert.equal(verify(true), PROVIDER_FILES, 'nothing recorded yet');
      assert.equal(verify(true), PROVIDER_FILES, 'and nothing could be');
      // Only the record is writable: that is enough, since recording changes no directory.
      fs.chmodSync(path.join(receipt.pin, '.content-check'), 0o600);
      assert.equal(verify(true), PROVIDER_FILES);
      fs.chmodSync(path.join(receipt.pin, '.content-check'), 0o400);
      assert.equal(verify(true), 0, 'a readable record is used');
      fs.chmodSync(path.join(lib, '3.mjs'), 0o600);
      await delay(150);
      assert.equal(verify(true), PROVIDER_FILES, 'the pin changed');
      assert.equal(verify(true), PROVIDER_FILES, 'and the record stays out of date');
    } finally {
      setWritable(receipt.pin, true);
    }
  },
);

const lostRecords: Record<string, (record: string, elsewhere: string) => void> = {
  'was removed': (record) => fs.unlinkSync(record),
  // What a gateway older than the record does: one read-only file for every pin.
  'is shared between pins': (record, elsewhere) => {
    fs.linkSync(record, elsewhere);
    fs.chmodSync(record, 0o400);
  },
  'is a link': (record, elsewhere) => {
    fs.unlinkSync(record);
    fs.writeFileSync(elsewhere, '');
    fs.symlinkSync(elsewhere, record);
  },
};
for (const [name, lose] of Object.entries(lostRecords))
  test(`a pin whose record ${name} gets its own again`, async (t) => {
    const { root, record, verify } = await pinnedTask(t);
    const elsewhere = path.join(root, 'elsewhere');
    lose(record, elsewhere);
    await delay(150);
    assert.equal(verify(true), PROVIDER_FILES, 'replaced');
    await delay(150);
    assert.equal(verify(true), PROVIDER_FILES, 'recorded');
    assert.equal(verify(true), 0);
    if (fs.existsSync(elsewhere)) assert.equal(fs.readFileSync(elsewhere, 'utf8'), '');
  });
