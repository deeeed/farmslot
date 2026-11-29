import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { evaluatePackParity, packParitySection } from './pack-parity.js';

const PROJECTS_DIR = join(import.meta.dirname, '../../../../projects');

function writePack(root: string, name: string, files: Record<string, string>): string {
  const dir = join(root, name);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  return dir;
}

test('farmslot-farm meets the full pack-parity baseline', () => {
  const report = evaluatePackParity(join(PROJECTS_DIR, 'farmslot-farm'), 'farmslot-farm');
  assert.deepEqual(report.findings, []);
  assert.equal(report.score, 100);
  assert.equal(report.checked, 12);
});

test('a minimal pack reports each missing baseline item as an advisory finding', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pack-parity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writePack(root, 'minimal-farm', {
    'project.json': JSON.stringify({ name: 'minimal-farm', review: { enabled: true } }),
    'templates/worker/dev.md': '# dev\n',
    'templates/worker/review.md': '# review\n',
  });
  const report = evaluatePackParity(join(root, 'minimal-farm'), 'minimal-farm');
  assert.deepEqual(
    report.findings.map((f) => [f.area, f.item]),
    [
      ['templates', 'templates/worker/review-fix.md'],
      ['templates', 'templates/worker/ci-fix.md'],
      ['templates', 'templates/worker/pr-complete.md'],
      ['observability', 'monitoring'],
      ['observability', 'auto_recovery'],
      ['observability', 'evidence_prefilter'],
      ['observability', 'worker_terminal'],
      ['self-improvement', 'debrief.prompt_file'],
      ['self-improvement', 'debrief.ask_on_clean'],
      ['self-improvement', 'learnings/LEARNINGS.md'],
    ],
  );
  assert.equal(report.score, 17);

  writePack(root, '.backup-farm', { 'project.json': JSON.stringify({ name: 'backup' }) });
  const { section, reports } = packParitySection(root);
  assert.equal(section.title, 'Pack parity');
  assert.deepEqual(reports, [report]);
  assert.equal(section.checks.length, 1);
  const [check] = section.checks;
  assert.equal(check.ok, true, 'parity gaps never fail doctor');
  assert.equal(check.warn, true);
  assert.match(check.detail ?? '', /^17% parity; missing templates\/worker\/review-fix\.md, /);
});

test('debrief wiring is validated: prompt file must exist and an invalid block is reported', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pack-parity-debrief-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const missingPrompt = writePack(root, 'missing-prompt-farm', {
    'project.json': JSON.stringify({
      debrief: { prompt_file: 'templates/debrief.md', ask_on_clean: true },
    }),
  });
  const missing = evaluatePackParity(missingPrompt, 'missing-prompt-farm').findings.filter(
    (f) => f.area === 'self-improvement',
  );
  assert.deepEqual(
    missing.map((f) => f.item),
    ['templates/debrief.md', 'learnings/LEARNINGS.md'],
  );

  const invalid = writePack(root, 'invalid-debrief-farm', {
    'project.json': JSON.stringify({ debrief: { ask_on_clean: 'yes' } }),
  });
  const invalidReport = evaluatePackParity(invalid, 'invalid-debrief-farm');
  const selfImprovement = invalidReport.findings.filter((f) => f.area === 'self-improvement');
  // An invalid block must not hide the learnings check that follows it.
  assert.deepEqual(
    selfImprovement.map((f) => f.item),
    ['debrief.prompt_file', 'debrief.ask_on_clean', 'learnings/LEARNINGS.md'],
  );
  for (const finding of selfImprovement.slice(0, 2)) {
    assert.match(finding.message, /ask_on_clean must be a boolean/);
  }
});

test('doctor section stays fail-open for an unreadable legacy pack', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pack-parity-legacy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writePack(root, 'broken-farm', { 'project.json': '{ not json' });
  writePack(root, 'not-a-pack', { 'README.md': '# notes\n' });
  const { section, reports } = packParitySection(root);
  assert.deepEqual(reports, []);
  assert.equal(section.checks.length, 1);
  assert.equal(section.checks[0].name, 'broken-farm');
  assert.equal(section.checks[0].ok, true);
  assert.equal(section.checks[0].warn, true);
  assert.match(section.checks[0].detail ?? '', /^project\.json unreadable: /);
});
