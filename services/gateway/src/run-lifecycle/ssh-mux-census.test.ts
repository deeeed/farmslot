// A real OpenSSH ControlPersist master left in a checkout, read with the real census commands.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { userInfo } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { leftoverCommands } from '../device-control/leftover-work.js';

import { processInSlotRepoReason } from './cleanup-hold.js';
import {
  checkoutlessPids,
  isSshMuxMaster,
  occupiesNoCheckout,
  parseLsofNames,
  parseProcessCensus,
} from './process-census.js';
import { runlessCensusOccupant } from './slot-teardown.js';

const SSHD = '/usr/sbin/sshd';
const read = (command: string, ...args: string[]) =>
  execFileSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const cwdsOf = (pid: number) => read('lsof', '-a', '-d', 'cwd', '-Fpn', '-p', String(pid));

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  await new Promise((resolve) => server.close(resolve));
  return address.port;
}

test(
  'an orphaned SSH ControlPersist master never holds the checkout, and is left running',
  { skip: existsSync(SSHD) ? false : `${SSHD} is not installed` },
  async (t) => {
    // The control socket path has a 104-byte limit, so this stays out of the long TMPDIR.
    const root = realpathSync(mkdtempSync('/tmp/ssh-mux-'));
    const repo = path.join(root, 'slot');
    mkdirSync(repo);
    const at = (name: string) => path.join(root, name);
    for (const key of ['host', 'user'])
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', at(key)]);
    writeFileSync(at('authorized'), read('cat', at('user.pub')), { mode: 0o600 });
    const port = await freePort();
    writeFileSync(
      at('sshd_config'),
      [
        `Port ${port}`,
        'ListenAddress 127.0.0.1',
        `HostKey ${at('host')}`,
        `AuthorizedKeysFile ${at('authorized')}`,
        `PidFile ${at('sshd.pid')}`,
        'StrictModes no',
        'UsePAM no',
      ].join('\n'),
    );
    const sshd = spawn(SSHD, ['-D', '-e', '-f', at('sshd_config')], { stdio: 'ignore' });
    const options = [
      ...['-F', '/dev/null', '-i', at('user'), '-p', String(port)],
      ...['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no'],
      ...['-o', `UserKnownHostsFile=${at('known')}`, '-o', `ControlPath=${at('cm')}`],
    ];
    const target = `${userInfo().username}@127.0.0.1`;
    t.after(() => {
      if (existsSync(at('cm')))
        execFileSync('ssh', [...options, '-O', 'exit', target], { stdio: 'ignore' });
      sshd.kill('SIGKILL');
      rmSync(root, { recursive: true, force: true });
    });
    const connect = [...options, '-o', 'ControlMaster=auto', '-o', 'ControlPersist=60'];
    for (let attempt = 0; ; attempt += 1) {
      try {
        // Its first command, run in the slot, leaves the master behind with that directory.
        execFileSync('ssh', [...connect, target, 'true'], { cwd: repo, stdio: 'ignore' });
        break;
      } catch (error) {
        if (attempt === 40) throw error;
        await delay(50);
      }
    }
    const checked = execFileSync('ssh', [...options, '-O', 'check', target], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const table = read('ps', '-ww', '-axo', 'pid=,ppid=,pgid=,lstart=,args=');
    const mux = parseProcessCensus(table).find((row) => row.command.includes(`${at('cm')} [mux]`));
    assert.ok(mux, `no mux master in the process table ${checked}`);
    const pid = Number(mux.pid);
    const cwds = cwdsOf(pid);
    assert.deepEqual(parseLsofNames(cwds), [[mux.pid, repo]], 'it does sit in the checkout');
    assert.equal(mux.parent, '1');

    // The three censuses that decide whether something still works in the checkout.
    const processes = `${pid} ${mux.parent} ${mux.group} ${mux.identity} ${mux.command}`;
    const runless = { repo, panes: [], residentPids: [], cwds };
    assert.equal(runlessCensusOccupant({ ...runless, processes }), null);
    const comm = parseProcessCensus(read('ps', '-axo', 'pid=,ppid=,pgid=,lstart=,comm='));
    const readArgs = async (pids: string[]) =>
      read('ps', '-ww', '-o', 'pid=,args=', '-p', pids.join(','));
    assert.ok((await checkoutlessPids(comm, readArgs)).has(mux.pid));
    const census = {
      repo,
      rows: [mux],
      cwds: new Map([[mux.pid, repo]]),
      residents: new Set<number>(),
    };
    assert.deepEqual(leftoverCommands(census), []);

    // A live client of the same connection is its own process, and it does hold the checkout.
    const client = spawn('ssh', [...options, target, 'sleep 30'], { cwd: repo, stdio: 'ignore' });
    t.after(() => client.kill('SIGKILL'));
    await new Promise((resolve) => client.once('spawn', resolve));
    const row = parseProcessCensus(
      read('ps', '-ww', '-o', 'pid=,ppid=,pgid=,lstart=,args=', '-p', String(client.pid)),
    )[0]!;
    assert.equal(occupiesNoCheckout(row, row.command), false);
    assert.equal(
      runlessCensusOccupant({
        ...runless,
        cwds: cwdsOf(client.pid!),
        processes: `${row.pid} ${row.parent} ${row.group} ${row.identity} ${row.command}`,
      }),
      processInSlotRepoReason(row.pid),
    );
    assert.doesNotThrow(() => process.kill(pid, 0), 'the shared connection stays up');
  },
);

test('only the title of a mux master, detached and leading its group, is exempt', () => {
  const master = 'ssh: /home/u/.ssh/cm/github.com-5d06 [mux]';
  const row = (command: string, parent = '1', group = 90) => ({
    pid: '90',
    parent,
    group,
    identity: 'Thu Dec 24 05:00:00 2026',
    command,
  });
  assert.equal(occupiesNoCheckout(row(master), `${master}    `), true);
  assert.equal(occupiesNoCheckout(row(master, '40'), master), false);
  assert.equal(occupiesNoCheckout(row(master, '1', 40), master), false);
  for (const args of [
    'ssh -fN -L 8080:localhost:80 host',
    'ssh -o ControlMaster=auto host tail -f app.log',
    'vim ssh: notes [mux]',
  ])
    assert.equal(isSshMuxMaster(args), false, args);
});

test('Linux names every ssh process alike, so its arguments decide', async () => {
  const row = (pid: string, parent = '1') => ({
    pid,
    parent,
    group: Number(pid),
    identity: 'Thu Dec 24 05:00:00 2026',
    command: 'ssh',
  });
  const args: Record<string, string> = {
    '90': 'ssh: /home/u/.ssh/cm/github.com-5d06 [mux]',
    '91': 'ssh -N -L 8080:localhost:80 host',
  };
  const asked: string[] = [];
  const exempt = await checkoutlessPids([row('90'), row('91'), row('92', '40')], async (pids) => {
    asked.push(...pids);
    return pids.map((pid) => `${pid} ${args[pid]}`).join('\n');
  });
  assert.deepEqual([...exempt], ['90']);
  assert.deepEqual(asked, ['90', '91']);
});
