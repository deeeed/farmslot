import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { planLocalEval } from '../scripts/local-eval-preflight.mjs';

const GIB = 1024 ** 3;
const script = fileURLToPath(new URL('../scripts/local-eval-preflight.mjs', import.meta.url));
const mac24 = {
  platform: 'darwin',
  totalMemBytes: 24 * GIB,
  nodeVersion: 'v22.12.0',
  hasGit: true,
  hasSandboxExec: true,
};

function run(args) {
  return spawnSync(process.execPath, args, { encoding: 'utf8' });
}

test('24 GB Mac gets two concurrent trials', () => {
  const report = planLocalEval(mac24);
  assert.equal(report.ok, true);
  assert.deepEqual(report.plan, { maxConcurrentTrials: 2, poolPatch: { max_concurrent_runs: 2 } });
  assert.deepEqual(report.profiles, { proof: true, devCapsule: true });
});

test('a resident local model shrinks the plan to one trial', () => {
  const report = planLocalEval({ ...mac24, localModelGb: 8 });
  assert.equal(report.plan.maxConcurrentTrials, 1);
  assert.equal(report.ok, true);
});

test('a blocked host gets no pool advice instead of an invalid cap', () => {
  const report = planLocalEval({
    ...mac24,
    totalMemBytes: 16 * GIB,
    localModelGb: 6,
    pool: { max_concurrent_runs: 3 },
  });
  assert.equal(report.ok, false);
  assert.deepEqual(report.plan, { maxConcurrentTrials: 0, poolPatch: null });
  assert.match(report.blockers.join('\n'), /one trial needs 7 GB/);
  assert.deepEqual(report.warnings, []);
});

test('without sandbox-exec only proof trials stay available', () => {
  const report = planLocalEval({ ...mac24, platform: 'linux', hasSandboxExec: false });
  assert.deepEqual(report.profiles, { proof: true, devCapsule: false });
  assert.match(report.warnings.join('\n'), /proof trials still run/);
});

test('node floor is 22.12 and missing git blocks', () => {
  assert.equal(planLocalEval({ ...mac24, nodeVersion: 'v22.11.9' }).ok, false);
  assert.equal(planLocalEval({ ...mac24, nodeVersion: 'v23.0.0' }).ok, true);
  const report = planLocalEval({ ...mac24, nodeVersion: 'v20.1.0', hasGit: false });
  assert.equal(report.blockers.length, 2);
});

test('pool caps above the plan or missing are flagged', () => {
  const over = planLocalEval({ ...mac24, pool: { max_concurrent_runs: 4 } });
  assert.match(over.warnings.join('\n'), /max_concurrent_runs 4 exceeds plan 2/);
  const missing = planLocalEval({ ...mac24, pool: {} });
  assert.match(missing.warnings.join('\n'), /no max_concurrent_runs; set it to 2/);
  assert.deepEqual(planLocalEval({ ...mac24, pool: { max_concurrent_runs: 2 } }).warnings, []);
});

test('CLI probes this host, reads a real pool file and runs through a symlink', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'local-eval-preflight-'));
  try {
    const poolPath = path.join(dir, 'pool.json');
    writeFileSync(poolPath, JSON.stringify({ max_concurrent_runs: 999 }));
    const link = path.join(dir, 'preflight.mjs');
    symlinkSync(script, link);

    for (const entry of [script, link]) {
      const res = run([entry, '--json', '--pool', poolPath]);
      const report = JSON.parse(res.stdout);
      assert.equal(report.schema, 'local-eval-preflight/2');
      assert.equal(res.status, report.ok ? 0 : 2, res.stderr);
      assert.equal(report.host.platform, process.platform);
    }

    const bad = run([script, '--local-model-gb', '-1']);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--local-model-gb must be a non-negative number/);

    for (const args of [['--pool'], ['--pool', ''], ['--pool', '--json']]) {
      const res = run([script, ...args]);
      assert.equal(res.status, 1, args.join(' '));
      assert.match(res.stderr, /--pool requires a value/);
    }

    const missingPool = run([script, '--pool', path.join(dir, 'nope.json')]);
    assert.equal(missingPool.status, 1);
    assert.match(missingPool.stderr, /^local-eval-preflight: ENOENT/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
