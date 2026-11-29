import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { cp, mkdir, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import type { SourceLock } from '@farmslot/protocol';
import {
  type FetchedSource,
  SourceGitStore,
  sourceLockDigest,
  SourceMaterializer,
  sourceTreeIdentity,
  type SourceVolume,
  SourceVolumeMissing,
} from '@farmslot/slot-config/sources';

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

test('a minimal pack reports each missing baseline item as an advisory finding', async (t) => {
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
  const { section, reports } = await packParitySection(root);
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

test('pack discovery stays advisory and a regular file as the projects root is reported', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pack-parity-discovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const notADir = join(root, 'projects-file');
  writeFileSync(notADir, 'not a directory\n');
  const fileRoot = await packParitySection(notADir);
  assert.deepEqual(fileRoot.reports, []);
  assert.equal(fileRoot.section.checks.length, 1);
  assert.equal(fileRoot.section.checks[0].ok, true);
  assert.equal(fileRoot.section.checks[0].warn, true);
  assert.match(fileRoot.section.checks[0].detail ?? '', /^cannot read .*projects-file: .*ENOTDIR/);
});

/** A read-only volume stand-in: the real one needs a mounted disk image. */
class FixtureVolume implements SourceVolume {
  async publish(tree: string, image: string, mount: string): Promise<void> {
    await cp(tree, mount, { recursive: true });
    await mkdir(dirname(image), { recursive: true });
    await cp(tree, image, { recursive: true });
  }
  async restore(): Promise<void> {}
  async verify(mount: string): Promise<void> {
    if (!(await readdir(mount)).includes('tree')) throw new SourceVolumeMissing('volume missing');
  }
}

class FixtureGit extends SourceGitStore {
  constructor(
    root: string,
    readonly sourceTree: string,
    readonly fetched: FetchedSource,
  ) {
    super(root);
  }
  async retain(): Promise<FetchedSource> {
    return this.fetched;
  }
  async export(_repo: string, _tree: FetchedSource, root: string): Promise<void> {
    await cp(this.sourceTree, root, { recursive: true });
  }
}

/** Materialize `tree` as the gateway would and return the materializer root and commit. */
async function materializePack(root: string, project: string, tree: string) {
  const treeDigest = await sourceTreeIdentity(tree, 'sha1');
  const commit = 'a'.repeat(40);
  const fetched: FetchedSource = {
    commit,
    refObject: commit,
    objectFormat: 'sha1',
    refKind: 'commit',
    files: [],
    treeDigest,
  };
  const content: Omit<SourceLock, 'digest'> = {
    schemaVersion: 1,
    context: { project },
    generation: 1,
    declarationRevision: 1,
    pinRevision: 0,
    packBindings: { [project]: { sourceId: 'packs', entry: project } },
    resolvedAt: '2026-11-29T00:00:00.000Z',
    entries: [
      {
        sourceId: 'packs',
        kind: 'pack',
        repo: 'https://example.test/owner/packs',
        declaredRef: 'main',
        effectiveRef: 'main',
        commit,
        objectFormat: 'sha1',
        treeDigest,
        resolutionGeneration: 1,
        scope: 'farm',
        dependencies: [],
      },
    ],
  };
  const lock = { ...content, digest: sourceLockDigest(content) };
  const materializationRoot = join(root, 'state/sources/gateway');
  const volume = new FixtureVolume();
  await new SourceMaterializer(
    'gateway',
    materializationRoot,
    new FixtureGit(materializationRoot, tree, fetched),
    volume,
  ).materialize(lock);
  return { materializationRoot, volume, commit };
}

test('a source-bound pack is evaluated from the gateway verified materialization', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pack-parity-sources-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // The source tree holds the pack at entry `bound-farm`; it misses every baseline item but dev.md.
  const tree = join(root, 'source-tree');
  writePack(tree, 'bound-farm', {
    'project.json': JSON.stringify({ name: 'bound-farm' }),
    'templates/worker/dev.md': '# dev\n',
  });
  const { materializationRoot, volume, commit } = await materializePack(root, 'bound-farm', tree);
  const configFile = join(root, 'sources.json');
  writeFileSync(
    configFile,
    JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      pollIntervalMs: 60000,
      sources: [{ id: 'packs', kind: 'pack', repo: 'https://example.test/owner/packs' }],
      packs: { 'bound-farm': { sourceId: 'packs', entry: 'bound-farm' } },
    }),
  );

  // No legacy projects directory at all: the bound pack is still evaluated.
  const sources = { configFile, materializationRoot, volume };
  const { section, reports } = await packParitySection(join(root, 'no-projects'), sources);
  assert.equal(reports.length, 1);
  const [report] = reports;
  assert.equal(report.project, 'bound-farm');
  assert.equal(report.score, 8);
  assert.equal(report.findings.length, 11);
  assert.equal(report.findings[0].item, 'templates/worker/review.md');
  assert.deepEqual(
    {
      sourceId: report.source?.sourceId,
      entry: report.source?.entry,
      commit: report.source?.commit,
    },
    { sourceId: 'packs', entry: 'bound-farm', commit },
  );
  assert.equal(section.checks.length, 1);
  assert.equal(section.checks[0].warn, true);
  assert.match(
    section.checks[0].detail ?? '',
    /^8% parity; missing .* \(source packs@aaaaaaaaaaaa\)$/,
  );

  // A same-named local directory is not what the gateway runs, so it is not scanned.
  const projects = join(root, 'projects');
  writePack(projects, 'bound-farm', { 'project.json': '{}' });
  writePack(projects, 'local-farm', { 'project.json': '{}' });
  const withLocal = await packParitySection(projects, sources);
  assert.deepEqual(
    withLocal.reports.map((r) => [r.project, Boolean(r.source)]),
    [
      ['bound-farm', true],
      ['local-farm', false],
    ],
  );

  // Drift in the materialized tree fails verification: a structured advisory with the reason.
  writeFileSync(
    join(
      materializationRoot,
      'mounts',
      readdirSync(join(materializationRoot, 'mounts'))[0],
      'tree/bound-farm/project.json',
    ),
    '{"name":"tampered"}',
  );
  const drifted = await packParitySection(projects, sources);
  const driftCheck = drifted.section.checks.find((c) => c.name === 'bound-farm');
  assert.equal(driftCheck?.warn, true);
  assert.match(
    driftCheck?.detail ?? '',
    /^source-bound to packs\/bound-farm; parity not evaluated: Source drift: packs$/,
  );
  assert.deepEqual(
    drifted.reports.map((r) => r.project),
    ['local-farm'],
  );

  // Unmaterialized binding, missing declaration and invalid declaration stay advisory.
  const empty = await packParitySection(projects, {
    configFile,
    materializationRoot: join(root, 'no-state'),
    volume,
  });
  assert.match(
    empty.section.checks.find((c) => c.name === 'bound-farm')?.detail ?? '',
    /parity not evaluated: the gateway has no source materializations in /,
  );
  assert.deepEqual(
    (
      await packParitySection(projects, {
        configFile: join(root, 'absent.json'),
        materializationRoot,
      })
    ).reports.map((r) => r.project),
    ['bound-farm', 'local-farm'],
  );
  writeFileSync(configFile, '{ not json');
  const invalid = await packParitySection(projects, sources);
  assert.equal(invalid.section.checks[0].name, 'sources');
  assert.equal(invalid.section.checks[0].warn, true);
  assert.deepEqual(
    invalid.reports.map((r) => r.project),
    ['bound-farm', 'local-farm'],
  );
});

test('doctor section stays fail-open for an unreadable legacy pack', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pack-parity-legacy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writePack(root, 'broken-farm', { 'project.json': '{ not json' });
  writePack(root, 'not-a-pack', { 'README.md': '# notes\n' });
  const { section, reports } = await packParitySection(root);
  assert.deepEqual(reports, []);
  assert.equal(section.checks.length, 1);
  assert.equal(section.checks[0].name, 'broken-farm');
  assert.equal(section.checks[0].ok, true);
  assert.equal(section.checks[0].warn, true);
  assert.match(section.checks[0].detail ?? '', /^project\.json unreadable: /);
});
