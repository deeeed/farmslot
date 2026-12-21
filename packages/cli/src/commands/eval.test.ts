import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { EvalCoveragePreflightResult } from '@farmslot/protocol';

import { coverageFailure, coverageParams, formatCoverage } from './eval.js';

const base = 'a'.repeat(40);
const other = 'b'.repeat(40);

test('cases come from a file and from repeated bases, with shared defaults', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'farmslot-eval-cases-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'split.json');
  const listed = { id: 'holdout-1', baseSha: base, platform: 'ios' };
  for (const content of [[listed], { cases: [listed] }]) {
    writeFileSync(file, JSON.stringify(content));
    assert.deepEqual(
      coverageParams({ project: 'app', cases: file, base: [other], machine: ['mini'] }),
      { project: 'app', cases: [listed, { baseSha: other }], machines: ['mini'] },
    );
  }
  // A saved request keeps its own host and platform limits; flags win.
  writeFileSync(file, JSON.stringify({ cases: [listed], platform: 'ios', machines: ['beta'] }));
  assert.deepEqual(coverageParams({ project: 'app', cases: file }), {
    project: 'app',
    cases: [listed],
    platform: 'ios',
    machines: ['beta'],
  });
  assert.deepEqual(coverageParams({ project: 'app', cases: file, machine: ['mini'] }).machines, [
    'mini',
  ]);
  writeFileSync(file, '{"cases": 1}');
  assert.throws(() => coverageParams({ project: 'app', cases: file }), /array of cases/u);
  writeFileSync(file, 'nope');
  assert.throws(() => coverageParams({ project: 'app', cases: file }), /Cannot read cases/u);
  assert.throws(() => coverageParams({ project: 'app' }), /--base or --cases/u);
});

const mixed: EvalCoveragePreflightResult = {
  project: 'app',
  covered: false,
  cases: [
    {
      id: 'dev-1',
      baseSha: base,
      status: 'covered',
      hosts: [
        {
          machine: 'mini',
          platform: 'ios',
          status: 'covered',
          artifact: { runId: '101', revision: base, match: 'exact', source: 'cache' },
        },
      ],
    },
    {
      id: 'holdout-1',
      baseSha: other,
      status: 'missing-native-build',
      hosts: [
        {
          machine: 'mini',
          platform: 'ios',
          status: 'missing-native-build',
          nativeFingerprint: 'f00d',
          detail: 'nothing cached\nmore',
        },
      ],
    },
  ],
  missingBuilds: [
    { platform: 'ios', nativeFingerprint: 'f00d', machines: ['mini'], caseIds: ['holdout-1'] },
  ],
};

test('the report names each host answer and the builds to provision', () => {
  assert.equal(
    formatCoverage(mixed),
    [
      'covered  dev-1',
      '  mini/ios  exact build 101 at aaaaaaaaaaaa (cache)',
      'missing-native-build  holdout-1',
      '  mini/ios  missing-native-build: fingerprint f00d; nothing cached',
      '1/2 cases covered',
      'Missing native builds:',
      '  f00d (ios, mini): holdout-1',
      '',
    ].join('\n'),
  );
});

test('only a fully covered split passes, and unverified is not reported as missing', () => {
  assert.equal(coverageFailure({ ...mixed, covered: true }), undefined);
  assert.equal(Reflect.get(coverageFailure(mixed) ?? {}, 'code'), 'NATIVE_BUILD_MISSING');
  const unverified = { ...mixed, cases: [{ ...mixed.cases[1], status: 'unverified' as const }] };
  assert.equal(
    Reflect.get(coverageFailure(unverified) ?? {}, 'code'),
    'NATIVE_COVERAGE_UNVERIFIED',
  );
});
