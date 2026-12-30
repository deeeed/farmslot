import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));

/** Source slot-common.sh with a stubbed `hostname`, then report is_local for each [host, machine]. */
function localities(t, { full, short }, pairs) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'slot-common-is-local-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  // An empty short name stands for a `hostname` without -s support.
  const shortBranch = short ? `echo '${short}'` : 'exit 1';
  writeFileSync(
    path.join(bin, 'hostname'),
    `#!/bin/sh\nif [ "$1" = -s ]; then ${shortBranch}; else echo '${full}'; fi\n`,
  );
  chmodSync(path.join(bin, 'hostname'), 0o755);
  const result = spawnSync(
    'bash',
    [
      '-ec',
      'source "$1"; shift; while [ $# -gt 0 ]; do if is_local "$1" "$2"; then echo local; else echo remote; fi; shift 2; done',
      '_',
      path.join(repo, 'scripts/lib/slot-common.sh'),
      ...pairs.flat(),
    ],
    {
      env: {
        PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
        HOME: root,
        FARMSLOT_HOME: path.join(root, '.farmslot-dev'),
        FARMSLOT_ROOT: repo,
        // Exported paths keep the source from starting the CLI to resolve them.
        FARMSLOT_POOL_DIR: path.join(root, 'pool'),
        FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
        FARMSLOT_CLI: path.join(repo, 'packages/cli/bin/farmslot.mjs'),
      },
      encoding: 'utf8',
      timeout: 30_000,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const verdicts = result.stdout.trim().split('\n');
  return Object.fromEntries(pairs.map((pair, i) => [pair.join(' '), verdicts[i]]));
}

test('is_local recognizes this machine when hostname ends in .local', (t) => {
  assert.deepEqual(
    localities(t, { full: 'macpro.local', short: 'macpro' }, [
      ['macpro.local', 'macpro'],
      ['macpro', 'macpro'],
      ['MacPro.Local', 'MACPRO'],
      ['macpro.local.', 'other'],
      ['203.0.113.7', 'macpro.local'],
      ['localhost', 'other'],
      ['127.0.0.1', 'other'],
      ['::1', 'other'],
      ['biggy.local', 'biggy'],
      ['biggy', 'biggy'],
      ['macpro2.local', 'macpro2'],
      ['', ''],
    ]),
    {
      'macpro.local macpro': 'local',
      'macpro macpro': 'local',
      'MacPro.Local MACPRO': 'local',
      'macpro.local. other': 'local',
      '203.0.113.7 macpro.local': 'local',
      'localhost other': 'local',
      '127.0.0.1 other': 'local',
      '::1 other': 'local',
      'biggy.local biggy': 'remote',
      'biggy biggy': 'remote',
      'macpro2.local macpro2': 'remote',
      ' ': 'remote',
    },
  );
});

test('is_local normalizes a mixed-case full hostname when hostname -s fails', (t) => {
  assert.deepEqual(
    localities(t, { full: 'MacPro.local.', short: '' }, [
      ['macpro.local', 'macpro'],
      ['biggy.local', 'biggy'],
    ]),
    { 'macpro.local macpro': 'local', 'biggy.local biggy': 'remote' },
  );
});
