import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  collectTcpMetrics,
  formatTcpSnapshotDetail,
  parseDarwinLsofTcpMetrics,
  parseTcpMetrics,
} from '../../src/node/tcp-metrics.js';

test('macOS counts TCP states and ranks owners using the netstat header', () => {
  const sample = parseTcpMetrics(
    'darwin',
    '40000\n40009\n',
    `
Active Internet connections (including servers)
Proto Recv-Q Send-Q Local Address Foreign Address (state) rhiwat shiwat pid epid state options
 tcp4 0 0 local.40001 peer.443 ESTABLISHED 0 0 101 0 0 0
 tcp6 0 0 local.40002 peer.443 ESTABLISHED 0 0 101 0 0 0
 tcp4 0 0 local.40003 peer.443 TIME_WAIT 0 0 0 0 0 0
 tcp4 0 0 local.40004 peer.443 ESTABLISHED 0 0 202 0 0 0
 tcp4 0 0 local.40005 peer.443 TIME_WAIT 0 0 0 0 0 0
 tcp4 0 0 local.8080 *.* LISTEN 0 0 303 0 0 0
`,
    '101 server\n202 helper\n303 listener',
  );
  assert.equal(sample.established, 3);
  assert.equal(sample.timeWait, 2);
  assert.equal(sample.total, 5);
  assert.equal(sample.ephemeralCapacity, 10);
  assert.equal(sample.warningThreshold, 5);
  assert.equal(sample.criticalThreshold, 8);
  assert.equal(sample.severity, 'warning');
  assert.deepEqual(sample.topProcesses, [
    { pid: 101, command: 'server', connections: 2 },
    { pid: 202, command: 'helper', connections: 1 },
  ]);
});

test('Linux ss includes unowned TIME_WAIT and each socket once despite shared descriptors', () => {
  const sample = parseTcpMetrics(
    'linux',
    '40000 40004',
    `
ESTAB 0 0 local:40000 peer:443 users:(("server",pid=101,fd=1),("server",pid=101,fd=2))
TIME-WAIT 0 0 local:40001 peer:443
ESTAB 0 0 local:40002 peer:443 users:(("helper",pid=202,fd=3))
TIME-WAIT 0 0 local:40003 peer:443
LISTEN 0 0 local:8080 *:*
`,
  );
  assert.equal(sample.total, 4);
  assert.equal(sample.severity, 'critical');
  assert.equal(sample.warningThreshold, 3);
  assert.equal(sample.criticalThreshold, 4);
  assert.equal(sample.topProcesses[0].connections, 1);
});

test('invalid range or unreadable socket table never reports healthy zero', () => {
  assert.throws(() => parseTcpMetrics('linux', 'bad', ''));
  assert.throws(() => parseTcpMetrics('linux', '40000 50000', 'permission denied'));
  assert.throws(() => parseTcpMetrics('darwin', '50000 40000', ''));
  assert.throws(() => parseTcpMetrics('darwin', '40000 50000', 'permission denied'));
});

test('collector bounds commands, caches for a minute, and coalesces concurrent samples', async () => {
  const calls: string[] = [];
  const runner = async (command: string, args: readonly string[]) => {
    calls.push([command, ...args].join(' '));
    if (command === 'cat') return '40000 50000';
    return 'ESTAB 0 0 local:40001 peer:443 users:(("server",pid=101,fd=1))';
  };
  const [first, second] = await Promise.all([
    collectTcpMetrics('linux', runner, 1000),
    collectTcpMetrics('linux', runner, 1000),
  ]);
  assert.deepEqual(first, second);
  await collectTcpMetrics('linux', runner, 1001);
  assert.equal(calls.length, 2);
  assert.equal(
    calls.some((call) => call.includes('lsof')),
    false,
  );
});

test('failed TCP commands report unknown health rather than zero connections', async () => {
  const metrics = await collectTcpMetrics(
    'linux',
    async () => {
      throw new Error('fixture timeout');
    },
    120000,
  );
  assert.equal(metrics.severity, 'unknown');
  if (metrics.severity === 'unknown') assert.match(metrics.error, /fixture timeout/);
});

test('snapshot detail includes counts and owners, with an explicit unavailable fallback', () => {
  const sample = parseTcpMetrics(
    'linux',
    '40000 40009',
    'ESTAB 0 0 local:40001 peer:443 users:(("server",pid=101,fd=1))',
  );
  assert.equal(
    formatTcpSnapshotDetail(sample),
    '1 connections (1 ESTABLISHED + 0 TIME_WAIT), ephemeral range 10; top owners: server pid 101: 1',
  );
  assert.equal(
    formatTcpSnapshotDetail({ ...sample, topProcesses: [] }),
    '1 connections (1 ESTABLISHED + 0 TIME_WAIT), ephemeral range 10; top owners: unavailable',
  );
});

test('parseDarwinLsofTcpMetrics validates header, deduplicates shared socket descriptors, and ranks top processes', () => {
  const sample = parseDarwinLsofTcpMetrics(
    '40000\n40009\n',
    `
COMMAND     PID   USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME
node        101 deeeed   14u  IPv4 0x1111111111111111      0t0  TCP 127.0.0.1:40001->127.0.0.1:7777 (ESTABLISHED)
node        101 deeeed   15u  IPv4 0x1111111111111111      0t0  TCP 127.0.0.1:40001->127.0.0.1:7777 (ESTABLISHED)
node        101 deeeed   16u  IPv4 0x2222222222222222      0t0  TCP 127.0.0.1:40002->127.0.0.1:7777 (ESTABLISHED)
ssh         202 deeeed    3u  IPv4 0x3333333333333333      0t0  TCP 10.0.0.1:40003->10.0.0.2:22 (ESTABLISHED)
ssh-child   203 deeeed    3u  IPv4 0x3333333333333333      0t0  TCP 10.0.0.1:40003->10.0.0.2:22 (ESTABLISHED)
curl        303 deeeed    5u  IPv4 0x4444444444444444      0t0  TCP 10.0.0.1:40004->10.0.0.2:443 (TIME_WAIT)
rapportd    404 deeeed   13u  IPv4 0x5555555555555555      0t0  TCP *:49277 (LISTEN)
ssh         202 deeeed    6u  IPv6 0x6666666666666666      0t0  TCP [::1]:40005->[::1]:22 (TIME_WAIT)
`,
  );
  // Duplicate FDs for the same socket handle (within PID 101 and shared across PID 202/203) count once in total.
  assert.equal(sample.established, 3);
  assert.equal(sample.timeWait, 2);
  assert.equal(sample.total, 5);
  assert.equal(sample.ephemeralCapacity, 10);
  assert.equal(sample.warningThreshold, 5);
  assert.equal(sample.criticalThreshold, 8);
  assert.equal(sample.severity, 'warning');
  assert.deepEqual(sample.topProcesses, [
    { pid: 101, command: 'node', connections: 2 },
    { pid: 202, command: 'ssh', connections: 2 },
    { pid: 203, command: 'ssh-child', connections: 1 },
    { pid: 303, command: 'curl', connections: 1 },
  ]);

  assert.throws(() => parseDarwinLsofTcpMetrics('bad', 'COMMAND PID USER NAME\n'), /port range/);
  assert.throws(
    () => parseDarwinLsofTcpMetrics('40000 50000', ''),
    /TCP socket table is unreadable/,
  );
  assert.throws(
    () => parseDarwinLsofTcpMetrics('40000 50000', 'permission denied\n'),
    /TCP socket table is unreadable/,
  );
});

test('darwin collectTcpMetrics uses lsof fallback without falsely reporting ok on partial data', async () => {
  const calls: string[] = [];
  // Below threshold: partial lsof subset stays severity: 'unknown' (never falsely reports 'ok').
  const belowThreshold = await collectTcpMetrics(
    'darwin',
    async (command, args) => {
      calls.push([command, ...args].join(' '));
      if (command === '/usr/sbin/sysctl') return '49152\n65535\n';
      if (command === '/usr/sbin/netstat') return '';
      if (command === '/bin/ps') return '101 node\n';
      if (command === '/usr/sbin/lsof') {
        return [
          'COMMAND     PID   USER   FD   TYPE DEVICE SIZE/OFF NODE NAME',
          'node        101 deeeed   14u  IPv4 0x1    0t0      TCP 127.0.0.1:49200->127.0.0.1:7777 (ESTABLISHED)',
          'node        101 deeeed   15u  IPv4 0x2    0t0      TCP 127.0.0.1:49201->127.0.0.1:7777 (TIME_WAIT)',
          'ssh         202 deeeed    3u  IPv4 0x3    0t0      TCP 127.0.0.1:22 (LISTEN)',
        ].join('\n');
      }
      throw new Error(`unexpected command: ${command}`);
    },
    1_000_000,
  );
  assert.equal(belowThreshold.severity, 'unknown');
  if (belowThreshold.severity === 'unknown') {
    assert.equal(belowThreshold.partial, true);
    assert.equal(belowThreshold.established, 1);
    assert.equal(belowThreshold.timeWait, 1);
    assert.equal(belowThreshold.total, 2);
    assert.deepEqual(belowThreshold.topProcesses, [{ pid: 101, command: 'node', connections: 2 }]);
    assert.match(
      belowThreshold.error,
      /Partial TCP census via lsof \(2 observed: 1 ESTABLISHED \+ 1 TIME_WAIT.*partial top owners: node pid 101: 2\)/,
    );
  }
  assert.equal(
    calls.some((call) => call === '/usr/sbin/lsof -nP -iTCP'),
    true,
  );

  // Above warning threshold: partial lsof subset already proves pressure, so surface 'warning'.
  const aboveWarning = await collectTcpMetrics(
    'darwin',
    async (command) => {
      if (command === '/usr/sbin/sysctl') return '40000\n40003\n';
      if (command === '/usr/sbin/netstat') return '';
      if (command === '/bin/ps') return '';
      if (command === '/usr/sbin/lsof') {
        return [
          'COMMAND     PID   USER   FD   TYPE DEVICE SIZE/OFF NODE NAME',
          'node        101 deeeed   14u  IPv4 0x1    0t0      TCP 127.0.0.1:40000->127.0.0.1:7777 (ESTABLISHED)',
          'node        101 deeeed   15u  IPv4 0x2    0t0      TCP 127.0.0.1:40001->127.0.0.1:7777 (ESTABLISHED)',
        ].join('\n');
      }
      throw new Error(`unexpected command: ${command}`);
    },
    1_100_000,
  );
  assert.equal(aboveWarning.severity, 'warning');
  if (aboveWarning.severity !== 'unknown') {
    assert.equal(aboveWarning.established, 2);
    assert.equal(aboveWarning.total, 2);
    assert.deepEqual(aboveWarning.topProcesses, [{ pid: 101, command: 'node', connections: 2 }]);
  }

  // Both netstat and lsof failing: fail closed with severity: 'unknown'.
  const bothFailed = await collectTcpMetrics(
    'darwin',
    async (command) => {
      if (command === '/usr/sbin/sysctl') return '49152\n65535\n';
      if (command === '/usr/sbin/netstat') return '';
      if (command === '/bin/ps') return '';
      if (command === '/usr/sbin/lsof') throw new Error('lsof denied');
      throw new Error(`unexpected command: ${command}`);
    },
    1_200_000,
  );
  assert.equal(bothFailed.severity, 'unknown');
  if (bothFailed.severity === 'unknown') assert.match(bothFailed.error, /lsof denied/);
});

test('darwin collectTcpMetrics uses sysctl pcbcount upper bound when netstat is unreadable', async () => {
  const lsofSample = [
    'COMMAND     PID   USER   FD   TYPE DEVICE SIZE/OFF NODE NAME',
    'node        101 deeeed   14u  IPv4 0x1    0t0      TCP 127.0.0.1:49200->127.0.0.1:7777 (ESTABLISHED)',
    'node        101 deeeed   15u  IPv4 0x2    0t0      TCP 127.0.0.1:49201->127.0.0.1:7777 (TIME_WAIT)',
  ].join('\n');

  const makeRunner =
    (range: string, pcbCount: string | Error) =>
    async (command: string, args: readonly string[]) => {
      if (command === '/usr/sbin/sysctl' && args.includes('net.inet.tcp.pcbcount')) {
        if (pcbCount instanceof Error) throw pcbCount;
        return pcbCount;
      }
      if (command === '/usr/sbin/sysctl') return range;
      if (command === '/usr/sbin/netstat') return '';
      if (command === '/bin/ps') return '101 node\n';
      if (command === '/usr/sbin/lsof') return lsofSample;
      throw new Error(`unexpected command: ${command}`);
    };

  // Low kernel PCB count guarantees ESTABLISHED + TIME_WAIT is below warning threshold -> ok.
  const healthy = await collectTcpMetrics(
    'darwin',
    makeRunner('49152\n65535\n', '240\n'),
    2_000_000,
  );
  assert.equal(healthy.severity, 'ok');
  if (healthy.severity !== 'unknown') {
    assert.equal(healthy.total, 240);
    assert.equal(healthy.pcbCount, 240);
    assert.equal(healthy.established, 1);
    assert.equal(healthy.timeWait, 1);
    assert.deepEqual(healthy.topProcesses, [{ pid: 101, command: 'node', connections: 2 }]);
    assert.equal(
      formatTcpSnapshotDetail(healthy),
      '240 kernel TCP PCBs (1 ESTABLISHED + 1 TIME_WAIT observed via lsof), ephemeral range 16384; top owners: node pid 101: 2',
    );
  }

  // Elevated kernel PCB count surfaces warning/critical even when lsof sees only a small subset.
  const warning = await collectTcpMetrics('darwin', makeRunner('40000\n40009\n', '5\n'), 2_100_000);
  assert.equal(warning.severity, 'warning');
  if (warning.severity !== 'unknown') {
    assert.equal(warning.total, 5);
    assert.equal(warning.pcbCount, 5);
  }

  const critical = await collectTcpMetrics(
    'darwin',
    makeRunner('40000\n40009\n', '8\n'),
    2_200_000,
  );
  assert.equal(critical.severity, 'critical');
  if (critical.severity !== 'unknown') {
    assert.equal(critical.total, 8);
    assert.equal(critical.pcbCount, 8);
  }

  // Unreadable pcbcount fails closed to severity: 'unknown'.
  const unreadable = await collectTcpMetrics(
    'darwin',
    makeRunner('49152\n65535\n', new Error('sysctl denied')),
    2_300_000,
  );
  assert.equal(unreadable.severity, 'unknown');
  if (unreadable.severity === 'unknown') assert.equal(unreadable.partial, true);
});
