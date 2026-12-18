'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  recordRecipeAttemptSelection,
  selectRecipeAttempt,
} = require('../scripts/retained-recipe-attempt.cjs');

const markHelper = path.resolve(__dirname, '../scripts/mark-checklist-step.cjs');

test('retained-recipe-attempt refuses passing partial --stop-after-node attempts', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'retained-partial-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const partialDir = path.join(dir, 'artifacts', 'recipe-runs', 'partial-1');
  mkdirSync(partialDir, { recursive: true });
  writeFileSync(
    path.join(partialDir, 'summary.json'),
    JSON.stringify({ status: 'pass', stopAfterNode: 'observe' }),
  );
  writeFileSync(path.join(partialDir, 'trace.json'), JSON.stringify({ entries: [] }));

  assert.equal(recordRecipeAttemptSelection(dir, partialDir), false);
  assert.equal(await selectRecipeAttempt(dir, partialDir), false);
  assert.equal(existsSync(path.join(dir, 'artifacts', 'latest-valid-recipe-run.json')), false);

  const completeDir = path.join(dir, 'artifacts', 'recipe-runs', 'complete-1');
  mkdirSync(completeDir, { recursive: true });
  writeFileSync(path.join(completeDir, 'summary.json'), JSON.stringify({ status: 'pass' }));
  assert.equal(recordRecipeAttemptSelection(dir, completeDir), true);
  assert.equal(existsSync(path.join(dir, 'artifacts', 'latest-valid-recipe-run.json')), true);
});

test('mark-checklist-step completion hint excludes passing partial --stop-after-node attempts', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mark-partial-hint-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inputs = path.join(dir, 'inputs');
  const artifacts = path.join(dir, 'artifacts');
  const partialRun = path.join(artifacts, 'recipe-runs', 'partial-stop');
  mkdirSync(inputs, { recursive: true });
  mkdirSync(partialRun, { recursive: true });
  writeFileSync(path.join(dir, 'CHECKLIST.md'), '# Checklist\n\n- [x] 1. Proof\n- [ ] 2. Done\n');
  writeFileSync(path.join(artifacts, 'report.md'), 'Report\n');
  writeFileSync(
    path.join(inputs, 'worker-terminal-contract.json'),
    JSON.stringify({
      schemaVersion: 1,
      flowType: 'dev',
      recordedEvidenceContractVersion: 1,
      commands: { complete: { report: 'artifacts/report.md', artifacts: ['artifacts/report.md'] } },
    }),
  );
  writeFileSync(path.join(partialRun, 'evidence-manifest.json'), '{"version":1,"standalone":[]}\n');
  writeFileSync(
    path.join(partialRun, 'summary.json'),
    JSON.stringify({ status: 'pass', stopAfterNode: 'observe' }),
  );

  const res = spawnSync(process.execPath, [markHelper, dir, 'complete', '--mark-last'], {
    encoding: 'utf8',
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /latest-valid-recipe-run\.json selects none/);
  assert.match(res.stderr, /None of them passed/);
  assert.doesNotMatch(res.stderr, /Passing attempts:/);
  assert.doesNotMatch(res.stderr, /retained-recipe-attempt\.cjs/);
});
