import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

test('a debrief prompt the production resolver refuses is a parity finding', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pack-parity-prompt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const debrief = JSON.stringify({
    debrief: { prompt_file: 'templates/debrief.md', ask_on_clean: true },
  });
  const promptFinding = (dir: string, project: string) =>
    evaluatePackParity(dir, project).findings.find((f) => f.item === 'templates/debrief.md');

  const oversized = writePack(root, 'oversized-farm', {
    'project.json': debrief,
    'templates/debrief.md': `# Debrief\n${'x'.repeat(64 * 1024)}\n`,
  });
  assert.match(promptFinding(oversized, 'oversized-farm')?.message ?? '', /debrief\.prompt_file/);

  // The prompt file is regular, but its parent directory is a symlink out of the pack.
  const outside = writePack(root, 'outside', { 'debrief.md': '# Debrief\n' });
  const linked = writePack(root, 'linked-farm', { 'project.json': debrief });
  symlinkSync(outside, join(linked, 'templates'));
  assert.ok(promptFinding(linked, 'linked-farm'), 'a symlinked parent is refused');

  const valid = writePack(root, 'valid-farm', {
    'project.json': debrief,
    'templates/debrief.md': '# Debrief\n',
  });
  assert.equal(promptFinding(valid, 'valid-farm'), undefined);
});

test('pack discovery stays advisory and lists source-bound packs without scanning them', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pack-parity-discovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // A regular file where the projects directory should be is reported, not thrown.
  const notADir = join(root, 'projects-file');
  writeFileSync(notADir, 'not a directory\n');
  const fileRoot = packParitySection(notADir);
  assert.deepEqual(fileRoot.reports, []);
  assert.equal(fileRoot.section.checks.length, 1);
  assert.equal(fileRoot.section.checks[0].ok, true);
  assert.equal(fileRoot.section.checks[0].warn, true);
  assert.match(fileRoot.section.checks[0].detail ?? '', /^cannot read .*projects-file: .*ENOTDIR/);

  const projects = join(root, 'projects');
  writePack(projects, 'local-farm', { 'project.json': '{}' });
  writePack(projects, 'bound-farm', { 'project.json': '{}' });
  const sources = join(root, 'sources.json');
  writeFileSync(
    sources,
    JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      pollIntervalMs: 60000,
      sources: [{ id: 'packs', kind: 'pack', repo: 'https://github.com/example/packs.git' }],
      packs: { 'bound-farm': { sourceId: 'packs', entry: 'bound-farm' } },
    }),
  );
  const bound = packParitySection(projects, sources);
  assert.deepEqual(
    bound.reports.map((r) => r.project),
    ['local-farm'],
  );
  const boundCheck = bound.section.checks.find((c) => c.name === 'bound-farm');
  assert.equal(boundCheck?.ok, true);
  assert.match(
    boundCheck?.detail ?? '',
    /^source-bound to packs\/bound-farm; parity not evaluated/,
  );

  // A missing declaration means a legacy farm; an invalid one is reported and local packs still scan.
  assert.deepEqual(
    packParitySection(projects, join(root, 'absent.json')).reports.map((r) => r.project),
    ['bound-farm', 'local-farm'],
  );
  writeFileSync(sources, '{ not json');
  const invalid = packParitySection(projects, sources);
  assert.equal(invalid.section.checks[0].name, 'sources');
  assert.equal(invalid.section.checks[0].warn, true);
  assert.deepEqual(
    invalid.reports.map((r) => r.project),
    ['bound-farm', 'local-farm'],
  );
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
