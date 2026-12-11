import assert from 'node:assert/strict';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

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
  return { root, file, fd };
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

test('a failed archive leaves the active log and the previous archive as they were', async (t) => {
  const { file, fd } = logFixture(t);
  writeFileSync(`${file}.1`, 'previous archive\n');
  writeSync(fd, 'line\n'.repeat(10));
  // The staged archive cannot be written (as with a full disk).
  mkdirSync(`${file}.1.partial`);

  await assert.rejects(capServiceLog(file, fd, 16));
  assert.equal(readFileSync(file, 'utf8'), 'line\n'.repeat(10));
  assert.equal(readFileSync(`${file}.1`, 'utf8'), 'previous archive\n');
});

test('a rotation that fails is reported and does not stop the service', async (t) => {
  const { file, fd } = logFixture(t);
  writeSync(fd, 'line\n'.repeat(10));
  mkdirSync(`${file}.1.partial`);
  const reported: string[] = [];
  t.mock.method(console, 'error', (message: string) => reported.push(message));

  await startServiceLogCap(file, fd, 16);
  assert.match(reported[0] ?? '', /could not rotate/);
  assert.equal(readFileSync(file, 'utf8'), 'line\n'.repeat(10));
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
