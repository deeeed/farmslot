import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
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

import {
  evaluatePackParity,
  filterPackParitySection,
  includePackParityInDoctor,
  packParitySection,
} from './pack-parity.js';
import { gatewayTemplateSourceEnv } from './pack-template-ambiguities.js';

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
  verifications = 0;
  async publish(tree: string, image: string, mount: string): Promise<void> {
    await cp(tree, mount, { recursive: true });
    await mkdir(dirname(image), { recursive: true });
    await cp(tree, image, { recursive: true });
  }
  async restore(): Promise<void> {}
  async verify(mount: string): Promise<void> {
    this.verifications++;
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

const SOURCE_REPO = 'https://example.test/owner/packs';

function sourcesJson(revision: number, packs: string[], ref = 'main'): string {
  return JSON.stringify({
    schemaVersion: 1,
    revision,
    pollIntervalMs: 60000,
    sources: [{ id: 'packs', kind: 'pack', repo: SOURCE_REPO, ref }],
    packs: Object.fromEntries(packs.map((pack) => [pack, { sourceId: 'packs', entry: pack }])),
  });
}

/**
 * Materialize one source tree as the gateway does and persist the authority's current
 * `{project}` lock for each pack, all at declaration revision 1 and pin revision 0.
 */
async function materializePacks(root: string, packs: string[], tree: string) {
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
  const stateRoot = join(root, 'state/sources');
  const materializationRoot = join(stateRoot, 'gateway');
  const volume = new FixtureVolume();
  const materializer = new SourceMaterializer(
    'gateway',
    materializationRoot,
    new FixtureGit(materializationRoot, tree, fetched),
    volume,
  );
  const locks: Record<string, SourceLock> = {};
  for (const project of packs) {
    const content: Omit<SourceLock, 'digest'> = {
      schemaVersion: 1,
      context: { project },
      generation: 1,
      declarationRevision: 1,
      pinRevision: 0,
      packBindings: Object.fromEntries(
        packs.map((pack) => [pack, { sourceId: 'packs', entry: pack }]),
      ),
      resolvedAt: '2026-11-29T00:00:00.000Z',
      entries: [
        {
          sourceId: 'packs',
          kind: 'pack',
          repo: SOURCE_REPO,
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
    await materializer.materialize(lock);
    locks[JSON.stringify({ project })] = lock;
  }
  const writeAuthority = (pinRevision: number, pins: Record<string, unknown> = {}) =>
    writeFileSync(
      join(stateRoot, 'authority.json'),
      JSON.stringify({ schemaVersion: 1, locks, pins, pinRevision }),
    );
  writeAuthority(0);
  volume.verifications = 0;
  return { stateRoot, materializationRoot, volume, commit, writeAuthority };
}

test('a source-bound pack is evaluated from the authority current, verified materialization', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pack-parity-sources-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // One source tree holds two packs; bound-farm misses every baseline item but dev.md.
  const tree = join(root, 'source-tree');
  writePack(tree, 'bound-farm', {
    'project.json': JSON.stringify({ name: 'bound-farm' }),
    'templates/worker/dev.md': '# dev\n',
  });
  writePack(tree, 'sibling-farm', { 'project.json': JSON.stringify({ name: 'sibling-farm' }) });
  const packs = ['bound-farm', 'sibling-farm'];
  const { stateRoot, materializationRoot, volume, commit, writeAuthority } = await materializePacks(
    root,
    packs,
    tree,
  );
  const configFile = join(root, 'sources.json');
  writeFileSync(configFile, sourcesJson(1, packs));
  const sources = { configFile, stateRoot, volume };

  // No legacy projects directory at all: both bound packs are still evaluated.
  const { section, reports } = await packParitySection(join(root, 'no-projects'), sources);
  assert.deepEqual(
    reports.map((r) => r.project),
    packs,
  );
  const [report] = reports;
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
  assert.match(
    section.checks[0].detail ?? '',
    /^8% parity; missing .* \(source packs@aaaaaaaaaaaa\)$/,
  );
  // Two current locks share one protected tree: it is verified once for the whole report.
  assert.equal(volume.verifications, 1);

  // A same-named local directory is not what the gateway runs, so it is not scanned.
  const projects = join(root, 'projects');
  writePack(projects, 'bound-farm', { 'project.json': '{}' });
  writePack(projects, 'local-farm', { 'project.json': '{}' });
  const withLocal = await packParitySection(projects, sources);
  assert.deepEqual(
    withLocal.reports.map((r) => [r.project, Boolean(r.source)]),
    [
      ['bound-farm', true],
      ['sibling-farm', true],
      ['local-farm', false],
    ],
  );

  const reasonFor = async (inputs: typeof sources, project = 'bound-farm') =>
    (await packParitySection(projects, inputs)).section.checks.find((c) => c.name === project);

  // A new declaration (here a changed ref) with only the old receipt present: not current.
  writeFileSync(configFile, sourcesJson(2, packs, 'release'));
  const declared = await reasonFor(sources);
  assert.equal(declared?.warn, true);
  assert.match(
    declared?.detail ?? '',
    /parity not evaluated: the gateway's lock is out of date \(declaration revision 2 replaced 1\)$/,
  );
  writeFileSync(configFile, sourcesJson(1, packs));

  // A pin published after the lock: the old lock and receipt no longer reflect the selection.
  writeAuthority(1, {
    pin: {
      sourceId: 'packs',
      selection: 'branch',
      ref: 'feature',
      scope: 'farm',
      targetId: 'farm',
      actor: 'operator',
      declarationRevision: 1,
      revision: 1,
      baseMainCommit: commit,
      createdAt: '2026-11-29T00:00:00.000Z',
    },
  });
  assert.match(
    (await reasonFor(sources))?.detail ?? '',
    /the gateway's lock is out of date \(pin revision 1 replaced 0\)$/,
  );
  writeAuthority(0);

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
  assert.match(
    drifted.section.checks.find((c) => c.name === 'bound-farm')?.detail ?? '',
    /^source-bound to packs\/bound-farm; parity not evaluated: Source drift: packs$/,
  );
  assert.deepEqual(
    drifted.reports.map((r) => r.project),
    ['local-farm'],
  );

  // No authority state, a missing declaration and an invalid declaration stay advisory.
  assert.match(
    (await reasonFor({ configFile, stateRoot: join(root, 'no-state'), volume }))?.detail ?? '',
    /parity not evaluated: the gateway has not opened its source authority$/,
  );
  assert.deepEqual(
    (
      await packParitySection(projects, { configFile: join(root, 'absent.json'), stateRoot })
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

test('a flow with several templates and no matching default fails doctor until a default exists', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pack-parity-templates-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = (defaults: unknown[]) =>
    JSON.stringify({ name: 'audio-farm', execution_templates: { sources: [], defaults } });
  writePack(root, 'audio-farm', {
    'project.json': project([]),
    'templates/worker/dev.md': '# dev\n',
    'templates/worker/dev-interactive.md': '# dev interactive\n',
    'templates/worker/review.md': '# review\n',
  });
  const ambiguous = await packParitySection(root);
  assert.deepEqual(ambiguous.reports[0]!.templateAmbiguities, [
    { flow: 'dev', runMode: 'autonomous', templateIds: ['dev/default', 'dev/interactive'] },
    { flow: 'dev', runMode: 'interactive', templateIds: ['dev/default', 'dev/interactive'] },
  ]);
  const failing = ambiguous.section.checks.filter((check) => !check.ok);
  assert.equal(failing.length, 1);
  assert.equal(failing[0]!.name, 'audio-farm execution templates');
  assert.match(
    failing[0]!.detail ?? '',
    /^flow dev \(autonomous\) is ambiguous between dev\/default, dev\/interactive; /,
  );
  assert.match(failing[0]!.hint ?? '', /"when":\{"flow":"dev","runMode":"autonomous"\}/);

  // A default for one run mode leaves the other ambiguous.
  writeFileSync(
    join(root, 'audio-farm/project.json'),
    project([{ when: { flow: 'dev', runMode: 'autonomous' }, templateId: 'dev/default' }]),
  );
  assert.deepEqual(
    (await packParitySection(root)).reports[0]!.templateAmbiguities.map((a) => a.runMode),
    ['interactive'],
  );

  writeFileSync(
    join(root, 'audio-farm/project.json'),
    project([{ when: { flow: 'dev' }, templateId: 'dev/default' }]),
  );
  const resolved = await packParitySection(root);
  assert.deepEqual(resolved.reports[0]!.templateAmbiguities, []);
  assert.equal(
    resolved.section.checks.every((check) => check.ok),
    true,
  );
});

test('template-folder packs and the farmslot-farm catalog have no ambiguous flow', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pack-parity-folder-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Without execution_templates the gateway picks the flow's default file.
  const folder = writePack(root, 'folder-farm', {
    'project.json': JSON.stringify({ name: 'folder-farm' }),
    'templates/worker/dev.md': '# dev\n',
    'templates/worker/dev-interactive.md': '# dev interactive\n',
  });
  assert.deepEqual(evaluatePackParity(folder, 'folder-farm').templateAmbiguities, []);
  assert.deepEqual(
    evaluatePackParity(join(PROJECTS_DIR, 'farmslot-farm'), 'farmslot-farm').templateAmbiguities,
    [],
  );
});

test('a source-bound pack resolves its configured template sources through the verified copy', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pack-parity-bound-templates-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tree = join(root, 'source-tree');
  // The competing template lives in another entry of the same source, as dispatch resolves it.
  writePack(tree, 'bound-farm', {
    'project.json': JSON.stringify({
      name: 'bound-farm',
      execution_templates: {
        sources: [{ id: 'shared', kind: 'package', root: { sourceId: 'packs', entry: 'shared' } }],
        defaults: [],
      },
    }),
    'templates/worker/dev.md': '# dev\n',
  });
  writePack(tree, 'shared', { 'dev/shared.md': '# shared dev\n' });
  const { stateRoot, volume } = await materializePacks(root, ['bound-farm'], tree);
  const configFile = join(root, 'sources.json');
  writeFileSync(configFile, sourcesJson(1, ['bound-farm']));

  const { section, reports } = await packParitySection(join(root, 'no-projects'), {
    configFile,
    stateRoot,
    volume,
  });
  assert.deepEqual(reports[0]!.unavailableTemplateSources, []);
  assert.deepEqual(
    reports[0]!.templateAmbiguities.map((a) => [a.flow, a.runMode, a.templateIds]),
    [
      ['dev', 'autonomous', ['dev/default', 'dev/shared']],
      ['dev', 'interactive', ['dev/default', 'dev/shared']],
    ],
  );
  assert.equal(section.checks.find((c) => c.name === 'bound-farm execution templates')?.ok, false);

  // Read as a plain directory, the source-rooted entry has no verified binding and says so.
  const local = evaluatePackParity(join(tree, 'bound-farm'), 'bound-farm');
  assert.deepEqual(local.templateAmbiguities, []);
  assert.deepEqual(local.unavailableTemplateSources, [{ id: 'shared', reason: 'invalid-root' }]);
  const projects = join(root, 'projects');
  writePack(projects, 'bound-farm', {
    'project.json': readFileSync(join(tree, 'bound-farm/project.json'), 'utf8'),
  });
  const warned = (await packParitySection(projects)).section.checks.find(
    (c) => c.name === 'bound-farm execution template sources',
  );
  assert.equal(warned?.warn, true);
  assert.match(warned?.detail ?? '', /not evaluated for ambiguity: shared \(invalid-root\)/);
});

test('a broken bound template source is reported and the rest of the catalog is still evaluated', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pack-parity-broken-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tree = join(root, 'source-tree');
  writePack(tree, 'bound-farm', {
    'project.json': JSON.stringify({
      name: 'bound-farm',
      execution_templates: {
        // The entry does not exist in the verified copy: binding it throws.
        sources: [{ id: 'gone', kind: 'package', root: { sourceId: 'packs', entry: 'removed' } }],
        defaults: [],
      },
    }),
    'templates/worker/dev.md': '# dev\n',
    'templates/worker/dev-interactive.md': '# dev interactive\n',
  });
  const { stateRoot, volume } = await materializePacks(root, ['bound-farm'], tree);
  const configFile = join(root, 'sources.json');
  writeFileSync(configFile, sourcesJson(1, ['bound-farm']));

  const { section, reports } = await packParitySection(join(root, 'no-projects'), {
    configFile,
    stateRoot,
    volume,
  });
  const [report] = reports;
  assert.equal(report?.unavailableTemplateSources.length, 1);
  assert.equal(report?.unavailableTemplateSources[0]?.id, 'gone');
  assert.ok(report?.unavailableTemplateSources[0]?.error);
  assert.deepEqual(
    report?.templateAmbiguities.map((a) => [a.runMode, a.templateIds]),
    [
      ['autonomous', ['dev/default', 'dev/interactive']],
      ['interactive', ['dev/default', 'dev/interactive']],
    ],
  );
  assert.equal(section.checks.find((c) => c.name === 'bound-farm execution templates')?.ok, false);
  assert.match(
    section.checks.find((c) => c.name === 'bound-farm execution template sources')?.detail ?? '',
    /not evaluated for ambiguity: gone \(invalid-root: /,
  );
});

test('doctor resolves configured source roots from the gateway host pool env', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pack-parity-pool-env-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const library = join(root, 'library');
  const pool = join(root, 'pool');
  mkdirSync(library);
  mkdirSync(pool);
  writePack(root, 'env-farm', {
    'project.json': JSON.stringify({
      name: 'env-farm',
      execution_templates: {
        sources: [{ id: 'team:library', kind: 'package', root: { env: 'PARITY_LIBRARY_ROOT' } }],
      },
    }),
  });
  delete process.env.PARITY_LIBRARY_ROOT;
  const unavailable = async () =>
    (await packParitySection(root, undefined, pool)).reports.find((r) => r.project === 'env-farm')!
      .unavailableTemplateSources;
  assert.deepEqual(await unavailable(), [{ id: 'team:library', reason: 'missing-environment' }]);
  // A clean install writes the root into this host's pool.env, not the process env.
  writeFileSync(
    join(pool, 'local.json'),
    JSON.stringify({
      machine: 'local',
      host: 'localhost',
      slots: [],
      env: { PARITY_LIBRARY_ROOT: library },
    }),
  );
  assert.deepEqual(await unavailable(), []);
});

test('doctor counts pools as local by the gateway rule: an SSH alias host is remote', (t) => {
  const pool = mkdtempSync(join(tmpdir(), 'pack-parity-alias-'));
  t.after(() => rmSync(pool, { recursive: true, force: true }));
  delete process.env.ALIAS_ROOT;
  const writePool = (host: string, machine: string) =>
    writeFileSync(
      join(pool, 'node.json'),
      JSON.stringify({ machine, host, slots: [], env: { ALIAS_ROOT: '/alias/root' } }),
    );
  // On OS hostname builder.local, host "builder" with machine "worker" is an SSH alias.
  writePool('builder', 'worker');
  assert.equal(gatewayTemplateSourceEnv(pool, 'builder.local').ALIAS_ROOT, undefined);
  writePool('builder.local', 'builder');
  assert.equal(gatewayTemplateSourceEnv(pool, 'builder.local').ALIAS_ROOT, '/alias/root');
});

test('a malformed local pool.env is a failed doctor check, not an aborted report', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pack-parity-bad-env-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pool = join(root, 'pool');
  mkdirSync(pool);
  writePack(root, 'bad-env-farm', { 'project.json': JSON.stringify({ name: 'bad-env-farm' }) });
  writeFileSync(
    join(pool, 'local.json'),
    JSON.stringify({ machine: 'local', host: 'localhost', slots: [], env: { PORT: 8080 } }),
  );
  const { section, reports } = await packParitySection(join(root), undefined, pool);
  const check = section.checks.find((c) => c.name === 'pool env');
  assert.equal(check?.ok, false);
  assert.match(check?.detail ?? '', /env\.PORT must be a string/);
  assert.deepEqual(
    reports.map((r) => r.project),
    ['bad-env-farm'],
  );
});

test('template ambiguity is checked only on the platforms a pack declares', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pack-parity-platforms-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pack = (name: string, platforms?: Record<string, unknown>) =>
    writePack(root, name, {
      'project.json': JSON.stringify({
        name,
        execution_templates: { sources: [], defaults: [] },
        ...(platforms ? { platforms } : {}),
      }),
      'templates/worker/qa.md': '# qa\n',
      'templates/worker/qa-mobile.md': '---\nplatforms: [android, ios]\n---\n# qa mobile\n',
    });
  const androidAmbiguity = (dir: string, name: string) =>
    evaluatePackParity(dir, name)
      .templateAmbiguities.filter((a) => a.platform === 'android')
      .map((a) => [a.flow, a.runMode, a.templateIds]);
  const ambiguous = [
    ['qa', 'autonomous', ['qa/default', 'qa/mobile']],
    ['qa', 'interactive', ['qa/default', 'qa/mobile']],
  ];

  // A desktop pack never dispatches on android: a shared android-only template is not its finding.
  const desktop = pack('desktop-farm', { 'chrome-extension': {} });
  assert.deepEqual(evaluatePackParity(desktop, 'desktop-farm').templateAmbiguities, []);
  // A pack that declares android still fails on the real android ambiguity.
  assert.deepEqual(
    androidAmbiguity(pack('mobile-farm', { android: {} }), 'mobile-farm'),
    ambiguous,
  );
  // Without declared platforms every named platform is still checked.
  assert.deepEqual(androidAmbiguity(pack('open-farm'), 'open-farm'), ambiguous);
});

test('filterPackParitySection hides advisory parity noise by default, keeps hard failures, and shows all in maintainer mode', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pack-parity-filter-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writePack(root, 'advisory-farm', {
    'project.json': JSON.stringify({ name: 'advisory-farm' }),
  });
  const advisoryOnly = await packParitySection(root);
  assert.equal(filterPackParitySection(advisoryOnly.section, { env: {} }), null);
  assert.deepEqual(
    filterPackParitySection(advisoryOnly.section, { includePackParity: true }),
    advisoryOnly.section,
  );
  assert.deepEqual(
    filterPackParitySection(advisoryOnly.section, { env: { FARMSLOT_DOCTOR_PACK_PARITY: '1' } }),
    advisoryOnly.section,
  );
  assert.deepEqual(
    filterPackParitySection(advisoryOnly.section, { env: { FARMSLOT_DOCTOR_VERBOSE: '1' } }),
    advisoryOnly.section,
  );

  // Hard failure (ambiguous execution templates) survives default filtering while advisory score rows stay hidden.
  writePack(root, 'ambiguous-farm', {
    'project.json': JSON.stringify({
      name: 'ambiguous-farm',
      execution_templates: { sources: [], defaults: [] },
    }),
    'templates/worker/dev.md': '# dev\n',
    'templates/worker/dev-interactive.md': '# dev interactive\n',
  });
  const withFailure = await packParitySection(root);
  const filtered = filterPackParitySection(withFailure.section, { env: {} });
  assert.equal(filtered?.title, 'Pack parity');
  assert.equal(filtered?.checks.length, 1);
  assert.equal(filtered?.checks[0]?.name, 'ambiguous-farm execution templates');
  assert.equal(filtered?.checks[0]?.ok, false);

  // Operational source diagnostics (unreadable sources.json) also survive default filtering so JSON/human keep the diagnosis.
  const badSources = join(root, 'bad-sources.json');
  writeFileSync(badSources, '{ not json');
  const withSourceDiag = await packParitySection(root, {
    configFile: badSources,
    stateRoot: join(root, 'state'),
  });
  const filteredDiag = filterPackParitySection(withSourceDiag.section, { env: {} });
  assert.ok(
    filteredDiag?.checks.some(
      (check) => check.name === 'sources' && check.detail?.includes('cannot read sources'),
    ),
    'unreadable sources diagnostic survives default parity filtering',
  );
  assert.equal(
    filteredDiag?.checks.some((check) => check.detail?.includes('% parity')),
    false,
    'maintainer parity percentage rows stay hidden',
  );

  assert.equal(includePackParityInDoctor({ env: {} }), false);
  assert.equal(includePackParityInDoctor({ env: { FARMSLOT_DOCTOR_PACK_PARITY: '1' } }), true);
  assert.equal(includePackParityInDoctor({ env: { FARMSLOT_DOCTOR_VERBOSE: '1' } }), true);
  assert.equal(
    includePackParityInDoctor({
      includePackParity: false,
      env: { FARMSLOT_DOCTOR_PACK_PARITY: '1' },
    }),
    false,
  );
});
