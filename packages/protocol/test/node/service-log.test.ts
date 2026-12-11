import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { capServiceLog, gatewayLogPath } from '../../src/node/service-log.js';

const logFixture = (t: test.TestContext) => {
  const root = mkdtempSync(path.join(tmpdir(), 'service-log-'));
  const file = path.join(root, 'service.log');
  // Opened as launchd and systemd open a service log: append-only.
  const fd = openSync(file, 'a');
  t.after(() => {
    closeSync(fd);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, file, fd };
};

test('a service log past the cap is kept as <file>.1 and later writes start the file again', (t) => {
  const { file, fd } = logFixture(t);
  writeSync(fd, 'old line\n'.repeat(4));

  assert.equal(capServiceLog(file, fd, 16), true);
  writeSync(fd, 'new line\n');

  assert.equal(readFileSync(`${file}.1`, 'utf8'), 'old line\n'.repeat(4));
  // An append-only descriptor writes at the new end: no hole of NUL bytes before it.
  assert.equal(readFileSync(file, 'utf8'), 'new line\n');
});

test('a service log within the cap is left alone', (t) => {
  const { file, fd } = logFixture(t);
  writeSync(fd, 'line\n');

  assert.equal(capServiceLog(file, fd, 16), false);
  assert.equal(readFileSync(file, 'utf8'), 'line\n');
});

test('output that is not the service log file is never truncated', (t) => {
  const { root, file, fd } = logFixture(t);
  writeSync(fd, 'line\n'.repeat(10));

  // A process run by hand, its output redirected elsewhere: the log is another file, or none.
  assert.equal(capServiceLog(path.join(root, 'other.log'), fd, 16), false);
  const other = openSync(path.join(root, 'service-other.log'), 'a');
  t.after(() => closeSync(other));
  writeSync(other, 'x');
  assert.equal(capServiceLog(file, other, 0), false);
  assert.equal(readFileSync(file, 'utf8'), 'line\n'.repeat(10));
});

test('the gateway log lives under the Farmslot home', () => {
  assert.equal(gatewayLogPath('/home/x/.farmslot'), '/home/x/.farmslot/logs/gateway.log');
});
