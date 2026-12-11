import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs, {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { capServiceLog, gatewayLogPath, startServiceLogCap } from '../../src/node/service-log.js';

const logFixture = (t: test.TestContext) => {
  const root = mkdtempSync(path.join(tmpdir(), 'service-log-'));
  const file = path.join(root, 'service.log');
  // Opened as launchd and systemd open the service log: append-only.
  const fd = openSync(file, 'a');
  t.after(() => {
    closeSync(fd);
    rmSync(root, { recursive: true, force: true });
  });
  // Staged copies, locks and claims: nothing a rotation should leave behind.
  const staged = () => readdirSync(root).filter((name) => name.startsWith('service.log.1.'));
  return { root, file, fd, staged };
};

/** Makes `<file>.1` impossible to replace: a directory that is not empty. */
const blockArchive = (file: string) => {
  mkdirSync(`${file}.1`);
  writeFileSync(path.join(`${file}.1`, 'kept'), 'previous archive\n');
};

/** Resolves once `done` holds, checking every few milliseconds for up to two seconds. */
const until = async (done: () => boolean) => {
  for (let waited = 0; !done(); waited += 5) {
    assert.ok(waited < 2_000, 'timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

test('a service log past the cap is kept as <file>.1 and later writes start the file again', async (t) => {
  const { file, fd } = logFixture(t);
  writeSync(fd, 'old line\n'.repeat(4));

  // The cap holds three lines: the archive keeps the newest three.
  assert.equal(await capServiceLog(file, fd, 27), true);
  writeSync(fd, 'new line\n');

  assert.equal(readFileSync(`${file}.1`, 'utf8'), 'old line\n'.repeat(3));
  // An append-only descriptor writes at the new end: no hole of NUL bytes before it.
  assert.equal(readFileSync(file, 'utf8'), 'new line\n');
});

test('only the newest cap-sized part of a backlog is archived', async (t) => {
  const { file, fd } = logFixture(t);
  writeSync(fd, 'a'.repeat(100) + 'b'.repeat(10));

  assert.equal(await capServiceLog(file, fd, 10), true);
  assert.equal(readFileSync(`${file}.1`, 'utf8'), 'b'.repeat(10));
  assert.equal(readFileSync(file, 'utf8'), '');
});

test('lines written while the archive is copied are kept in it', async (t) => {
  const { file, fd } = logFixture(t);
  writeSync(fd, 'old line\n'.repeat(4));

  const capping = capServiceLog(file, fd, 27);
  // The size was sampled; the copy has not finished.
  writeSync(fd, 'during the copy\n');
  assert.equal(await capping, true);

  assert.equal(readFileSync(`${file}.1`, 'utf8'), 'old line\n'.repeat(3) + 'during the copy\n');
  assert.equal(readFileSync(file, 'utf8'), '');
});

test('a short catch-up write is finished before the archive is published', async (t) => {
  const { file, fd } = logFixture(t);
  writeSync(fd, 'old line\n'.repeat(4));
  // A filling disk takes at most four bytes per write to the archive.
  const original = fs.writeSync;
  const writes = t.mock.method(fs, 'writeSync', function (this: unknown, ...args: unknown[]) {
    const [target, buffer, offset, length] = args as [number, Buffer, number, number];
    return target === fd
      ? Reflect.apply(original, this, args)
      : original(target, buffer, offset, Math.min(length, 4));
  });
  syncBuiltinESMExports();
  try {
    const capping = capServiceLog(file, fd, 27);
    writeSync(fd, 'during the copy\n');
    assert.equal(await capping, true);
  } finally {
    writes.mock.restore();
    syncBuiltinESMExports();
  }

  assert.ok(writes.mock.callCount() > 2);
  assert.equal(readFileSync(`${file}.1`, 'utf8'), 'old line\n'.repeat(3) + 'during the copy\n');
});

test('the archive is no more readable than the log it copies', async (t) => {
  // A shared host's default umask would leave a new file readable by everyone.
  const umask = process.umask(0o022);
  t.after(() => process.umask(umask));
  const { file, fd } = logFixture(t);
  chmodSync(file, 0o600);
  writeSync(fd, 'secret\n'.repeat(4));

  assert.equal(await capServiceLog(file, fd, 14), true);
  assert.equal(statSync(`${file}.1`).mode & 0o077, 0);
});

test('a failed archive leaves the active log and the previous archive as they were', async (t) => {
  const { file, fd, staged } = logFixture(t);
  writeSync(fd, 'line\n'.repeat(10));
  // The staged copy is written in full, then cannot replace the archive.
  blockArchive(file);

  await assert.rejects(capServiceLog(file, fd, 16));
  assert.equal(readFileSync(file, 'utf8'), 'line\n'.repeat(10));
  assert.equal(readFileSync(path.join(`${file}.1`, 'kept'), 'utf8'), 'previous archive\n');
  assert.deepEqual(staged(), []);
});

test('two services sharing one log rotate it once', async (t) => {
  const { file, fd, staged } = logFixture(t);
  // A second service appending to the same log, as prod and dev gateways on one home do.
  const other = openSync(file, 'a');
  t.after(() => closeSync(other));
  writeSync(fd, 'old line\n'.repeat(4));

  const capped = await Promise.all([capServiceLog(file, fd, 27), capServiceLog(file, other, 27)]);
  assert.deepEqual([...capped].sort(), [false, true]);
  assert.equal(readFileSync(`${file}.1`, 'utf8'), 'old line\n'.repeat(3));
  assert.equal(readFileSync(file, 'utf8'), '');
  assert.deepEqual(staged(), []);
});

test('output past the catch-up bound during the copy keeps the log whole for the next check', async (t) => {
  const { file, fd, staged } = logFixture(t);
  writeSync(fd, 'old line\n'.repeat(4));

  const capping = capServiceLog(file, fd, 27);
  // More than one synchronous step should carry (64 KiB at small caps).
  writeSync(fd, 'x'.repeat(65 * 1024));
  assert.equal(await capping, false);

  assert.equal(readFileSync(file, 'utf8'), 'old line\n'.repeat(4) + 'x'.repeat(65 * 1024));
  assert.deepEqual(readdirSync(path.dirname(file)).sort(), ['service.log']);
  assert.deepEqual(staged(), []);
});

test('a rotation lock held by another live process leaves the log alone', async (t) => {
  const { file, fd } = logFixture(t);
  writeSync(fd, 'old line\n'.repeat(4));
  // The parent process is alive and is not this one.
  writeFileSync(`${file}.1.lock`, `${process.ppid}\n`);

  assert.equal(await capServiceLog(file, fd, 27), false);
  assert.equal(readFileSync(file, 'utf8'), 'old line\n'.repeat(4));
  assert.equal(readFileSync(`${file}.1.lock`, 'utf8'), `${process.ppid}\n`);
});

test('a lock and staged copy left by a stopped rotation are reclaimed', async (t) => {
  const { file, fd, staged } = logFixture(t);
  writeSync(fd, 'old line\n'.repeat(4));
  const child = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.equal(child.status, 0);
  writeFileSync(`${file}.1.lock`, `${child.pid}\n`);
  writeFileSync(`${file}.1.${child.pid}-1.partial`, 'half a copy');

  assert.equal(await capServiceLog(file, fd, 27), true);
  assert.equal(readFileSync(`${file}.1`, 'utf8'), 'old line\n'.repeat(3));
  assert.deepEqual(staged(), []);
});

/** Runs a rotation in its own process once `go` exists, so separate processes contend. */
function rotator(t: test.TestContext, root: string, file: string, name: string) {
  const module = fileURLToPath(new URL('../../src/node/service-log.ts', import.meta.url));
  const script = `
    import { existsSync, openSync, writeFileSync } from 'node:fs';
    import { capServiceLog } from ${JSON.stringify(module)};
    const [file, ready, go] = process.argv.slice(1);
    const fd = openSync(file, 'a');
    writeFileSync(ready, '');
    while (!existsSync(go)) await new Promise((resolve) => setTimeout(resolve, 1));
    process.stdout.write(String(await capServiceLog(file, fd, 27)));`;
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      script,
      file,
      path.join(root, `${name}.ready`),
      path.join(root, 'go'),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  t.after(() => child.kill());
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => (out += String(chunk)));
  child.stderr.on('data', (chunk: Buffer) => (out += String(chunk)));
  return new Promise<string>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', () => resolve(out.trim()));
  });
}

test('two processes contending for an abandoned lock publish one archive', async (t) => {
  const { root, file, fd, staged } = logFixture(t);
  writeSync(fd, 'old line\n'.repeat(4));
  const dead = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.equal(dead.status, 0);
  writeFileSync(`${file}.1.lock`, `${dead.pid}\n`);

  const runs = ['a', 'b'].map((name) => rotator(t, root, file, name));
  await until(() => ['a', 'b'].every((name) => existsSync(path.join(root, `${name}.ready`))));
  writeFileSync(path.join(root, 'go'), '');
  const results = await Promise.allSettled(runs);

  const outputs = results.map((result) => (result.status === 'fulfilled' ? result.value : ''));
  // One rotates; the other finds the lock held or the log already capped, and neither fails.
  assert.deepEqual([...outputs].sort(), ['false', 'true'], outputs.join(' | '));
  assert.equal(readFileSync(`${file}.1`, 'utf8'), 'old line\n'.repeat(3));
  assert.equal(readFileSync(file, 'utf8'), '');
  assert.deepEqual(staged(), []);
});

test('a stage swept by another rotation is never published as a fragment', async (t) => {
  const { root, file, fd, staged } = logFixture(t);
  writeFileSync(`${file}.1`, 'previous archive\n');
  writeSync(fd, 'old line\n'.repeat(4));
  // Another rotation's sweep removes this one's stage while it is being written.
  const probe = await open(path.join(root, 'probe'), 'w');
  const handle = Object.getPrototypeOf(probe) as {
    write: (...args: unknown[]) => Promise<unknown>;
  };
  await probe.close();
  const write = handle.write;
  t.mock.method(handle, 'write', function (this: unknown, ...args: unknown[]) {
    for (const name of readdirSync(root))
      if (name.endsWith('.partial')) rmSync(path.join(root, name));
    return write.apply(this, args);
  });

  const capping = capServiceLog(file, fd, 27);
  writeSync(fd, 'during the copy\n');
  await assert.rejects(capping, { code: 'ENOENT' });
  assert.equal(readFileSync(`${file}.1`, 'utf8'), 'previous archive\n');
  assert.equal(readFileSync(file, 'utf8'), 'old line\n'.repeat(4) + 'during the copy\n');
  assert.deepEqual(staged(), []);
});

test('a rotation whose lock another process reclaimed neither publishes nor releases it', async (t) => {
  const { root, file, fd } = logFixture(t);
  writeFileSync(`${file}.1`, 'previous archive\n');
  writeSync(fd, 'old line\n'.repeat(4));
  // Mid-copy, another process judges this lock abandoned and takes its place.
  const probe = await open(path.join(root, 'probe'), 'w');
  const handle = Object.getPrototypeOf(probe) as {
    write: (...args: unknown[]) => Promise<unknown>;
  };
  await probe.close();
  const write = handle.write;
  t.mock.method(handle, 'write', function (this: unknown, ...args: unknown[]) {
    rmSync(`${file}.1.lock`, { force: true });
    writeFileSync(`${file}.1.lock`, `${process.ppid}\n`);
    return write.apply(this, args);
  });

  assert.equal(await capServiceLog(file, fd, 27), false);
  assert.equal(readFileSync(`${file}.1`, 'utf8'), 'previous archive\n');
  assert.equal(readFileSync(file, 'utf8'), 'old line\n'.repeat(4));
  assert.equal(readFileSync(`${file}.1.lock`, 'utf8'), `${process.ppid}\n`);
  assert.deepEqual(
    readdirSync(root).filter((name) => name.endsWith('.partial')),
    [],
  );
});

test('a full disk during the copy reports that error and keeps both files', async (t) => {
  const { root, file, fd, staged } = logFixture(t);
  writeFileSync(`${file}.1`, 'previous archive\n');
  const backlog = 'x'.repeat(299) + '\n';
  writeSync(fd, backlog.repeat(1000));
  const probe = await open(path.join(root, 'probe'), 'w');
  const handle = Object.getPrototypeOf(probe) as Record<
    'write' | 'writev',
    (...args: unknown[]) => Promise<unknown>
  >;
  await probe.close();
  // The first chunk lands, the next one finds the disk full.
  let writes = 0;
  const full = () =>
    Promise.reject(Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }));
  for (const method of ['write', 'writev'] as const) {
    const original = handle[method];
    t.mock.method(handle, method, function (this: unknown, ...args: unknown[]) {
      writes += 1;
      return writes > 1 ? full() : original.apply(this, args);
    });
  }

  await assert.rejects(capServiceLog(file, fd, 200 * 1024), { code: 'ENOSPC' });
  assert.ok(writes > 1);
  assert.equal(readFileSync(`${file}.1`, 'utf8'), 'previous archive\n');
  assert.equal(readFileSync(file, 'utf8'), backlog.repeat(1000));
  assert.deepEqual(staged(), []);
});

test('a lock left long enough ago is abandoned even if its pid is alive again', async (t) => {
  const { file, fd } = logFixture(t);
  writeSync(fd, 'old line\n'.repeat(4));
  // The parent is alive: this pid was reused after the rotation that held the lock stopped.
  writeFileSync(`${file}.1.lock`, `${process.ppid}\n`);
  const hourAgo = new Date(Date.now() - 3_600_000);
  utimesSync(`${file}.1.lock`, hourAgo, hourAgo);

  assert.equal(await capServiceLog(file, fd, 27), true);
  assert.equal(readFileSync(`${file}.1`, 'utf8'), 'old line\n'.repeat(3));
});

test("claims left by a stopped rotation are swept, a live claimant's are kept", async (t) => {
  const { file, fd, staged } = logFixture(t);
  writeSync(fd, 'old line\n'.repeat(4));
  const dead = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  writeFileSync(`${file}.1.lock.${dead.pid}-3`, `${dead.pid}\n`);
  writeFileSync(`${file}.1.lock.${process.ppid}-1`, `${process.ppid}\n`);

  assert.equal(await capServiceLog(file, fd, 27), true);
  assert.deepEqual(staged(), [`service.log.1.lock.${process.ppid}-1`]);
});

test('a failed rotation is reported, the service keeps running, and the minute check retries', async (t) => {
  const { file, fd } = logFixture(t);
  writeSync(fd, 'line\n'.repeat(10));
  blockArchive(file);
  const reported: string[] = [];
  // Only the cap's own lines: Node 22 reports the mock timers' ExperimentalWarning here too.
  const record = (message: unknown) => {
    if (String(message).startsWith('[service-log]')) reported.push(String(message));
  };
  t.mock.method(console, 'error', record);
  t.mock.method(console, 'log', record);
  t.mock.timers.enable({ apis: ['setInterval'] });

  t.after(await startServiceLogCap(file, fd, 15));
  assert.match(reported[0] ?? '', /could not rotate/);
  assert.equal(readFileSync(file, 'utf8'), 'line\n'.repeat(10));

  rmSync(`${file}.1`, { recursive: true });
  t.mock.timers.tick(60_000);
  await until(() => reported.length === 2);
  assert.match(reported[1] ?? '', /previous kept in/);
  assert.equal(readFileSync(`${file}.1`, 'utf8'), 'line\n'.repeat(3));
  assert.equal(readFileSync(file, 'utf8'), '');
});

test('a service log within the cap is left alone', async (t) => {
  const { file, fd } = logFixture(t);
  writeSync(fd, 'line\n');

  assert.equal(await capServiceLog(file, fd, 16), false);
  assert.equal(readFileSync(file, 'utf8'), 'line\n');
});

test('output that is not the service log file is never truncated', async (t) => {
  const { root, file, fd } = logFixture(t);
  writeSync(fd, 'line\n'.repeat(10));

  // A process run by hand, its output redirected elsewhere: the log is another file, or none.
  assert.equal(await capServiceLog(path.join(root, 'other.log'), fd, 16), false);
  const other = openSync(path.join(root, 'service-other.log'), 'a');
  t.after(() => closeSync(other));
  writeSync(other, 'x');
  assert.equal(await capServiceLog(file, other, 0), false);
  assert.equal(readFileSync(file, 'utf8'), 'line\n'.repeat(10));
});

test('the gateway log lives under the Farmslot home', () => {
  assert.equal(gatewayLogPath('/home/x/.farmslot'), '/home/x/.farmslot/logs/gateway.log');
});
