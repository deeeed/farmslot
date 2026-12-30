import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { recoverStoppedNativeHost } from './host-cleanup-recovery.js';
import { stopOrphanedHost } from './host-orphan.js';
import { processStartIdentity, readJournal } from './storage.js';

// Above every PID that macOS and Linux allocate, so the real process checks find them absent.
const supervisor = 100039801;
const host = 100039802;
const birth = 'Thu Jan  1 00:00:00 1970';
const MIB = 1024 * 1024;

/** The home of a killed supervisor whose only session ran `runner`, a real process. */
async function withHome(
  run: (home: {
    root: string;
    journal: string;
    first: string;
    last: string;
    runnerExit: Promise<unknown>;
  }) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'native-journal-large-'));
  const runner = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
  try {
    await once(runner, 'spawn');
    const runnerExit = once(runner, 'exit');
    const pid = runner.pid!;
    for (const name of ['lock', 'sessions']) mkdirSync(join(root, name), { mode: 0o700 });
    const write = (name: string, value: unknown) =>
      writeFileSync(join(root, name), JSON.stringify(value), { mode: 0o600 });
    write('lock/owner.json', { pid: supervisor, identity: birth });
    write('worker.json', { pid: host, identity: birth });
    write('cleanup.json', {
      hostPid: host,
      state: 'unknown',
      observedProcesses: [{ pid: host, parent: supervisor, group: supervisor, identity: birth }],
    });
    const info = { generation: 'one', hostPid: host, processPid: pid, state: 'idle' };
    const processes = [{ pid, parent: host, group: pid, identity: processStartIdentity(pid) }];
    await run({
      root,
      journal: join(root, 'sessions', 'retired.journal'),
      first: `${JSON.stringify({ info, processes })}\n`,
      last: `${JSON.stringify({ info })}\n`,
      runnerExit,
    });
  } finally {
    runner.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
  }
  assert.equal(existsSync(root), false);
}

function recoveredSha256(root: string): string {
  const cleanup = JSON.parse(readFileSync(join(root, 'cleanup.json'), 'utf8'));
  assert.equal(cleanup.state, 'complete');
  const receipt = JSON.parse(readFileSync(join(root, cleanup.recoveryReceipt), 'utf8'));
  return receipt.journalSha256['retired.journal'];
}

test('a 520 MiB journal is recovered, read and searched for runners', async () => {
  await withHome(async ({ root, journal, first, last, runnerExit }) => {
    const hash = createHash('sha256');
    const filler = Buffer.from(`${JSON.stringify({ text: 'x'.repeat(MIB - 12) })}\n`);
    assert.equal(filler.length, MIB);
    const fd = openSync(journal, 'wx', 0o600);
    try {
      const append = (bytes: Buffer) => {
        assert.equal(writeSync(fd, bytes), bytes.length);
        hash.update(bytes);
      };
      append(Buffer.from(first));
      for (let written = 0; written < 520; written++) append(filler);
      append(Buffer.from(last));
    } finally {
      closeSync(fd);
    }
    const { size } = statSync(journal);
    assert.ok(size > 0x1fffffe8, 'larger than the longest V8 string');

    // Only the first line of the journal names the runner.
    await stopOrphanedHost(root, assert.fail);
    assert.deepEqual(await runnerExit, [null, 'SIGKILL']);

    recoverStoppedNativeHost(root, supervisor, host);
    assert.equal(recoveredSha256(root), hash.digest('hex'));

    const lines = readJournal(journal);
    assert.equal(lines.length, 522);
    assert.equal(`${lines[0]}\n`, first);
    assert.equal(`${lines.at(-1)}\n`, last);
    assert.equal(statSync(journal).size, size);
  });
});

test('journal readers join lines and characters that cross a chunk boundary', async () => {
  await withHome(async ({ root, journal, first, last, runnerExit }) => {
    // Three-byte characters: no 256 KiB boundary inside the long line falls between all of them.
    const long = JSON.stringify({ text: '語'.repeat(300_000) });
    const bytes = `${first}\n${long}\n${last}`;
    const torn = '{"processes":[{"pid"';
    writeFileSync(journal, bytes + torn, { mode: 0o600 });
    await stopOrphanedHost(root, assert.fail);
    assert.deepEqual(await runnerExit, [null, 'SIGKILL']);
    assert.equal(readFileSync(journal, 'utf8'), bytes + torn, 'orphan cleanup only reads');

    assert.deepEqual(readJournal(journal), [first.trimEnd(), long, last.trimEnd()]);
    assert.equal(readFileSync(journal, 'utf8'), bytes, 'the incomplete last line is dropped');
    recoverStoppedNativeHost(root, supervisor, host);
    assert.equal(recoveredSha256(root), createHash('sha256').update(bytes).digest('hex'));
  });
});

test('recovery refuses a torn, shared or linked journal and leaves it unchanged', async () => {
  await withHome(async ({ root, journal, first, last, runnerExit }) => {
    writeFileSync(journal, first + last, { mode: 0o600 });
    await stopOrphanedHost(root, assert.fail);
    await runnerExit;
    const recover = () => recoverStoppedNativeHost(root, supervisor, host);

    appendFileSync(journal, '{"torn"');
    assert.throws(recover, /incomplete session journal/);
    assert.equal(readFileSync(journal, 'utf8'), `${first}${last}{"torn"`);

    writeFileSync(journal, first + last);
    chmodSync(journal, 0o644);
    assert.throws(recover, /private, owned regular files/);

    chmodSync(journal, 0o600);
    const target = join(root, 'elsewhere');
    renameSync(journal, target);
    symlinkSync(target, journal);
    assert.throws(recover, { code: 'ELOOP' });

    rmSync(journal);
    renameSync(target, journal);
    recover();
    recoveredSha256(root);
  });
});
