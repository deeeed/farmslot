import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  isSkillOnlyRun,
  type Run,
  RUN_BUNDLE_VERSION,
  validateAcceptanceStatusLedger,
} from '@farmslot/protocol';

import { packFarmrunDirectory, unpackFarmrunArchive, writeBundleManifest } from './archive.js';
import { sha256File, sha256Text } from './hashing.js';
import {
  exportRunsToBundle,
  importBundle,
  packTask,
  type PackTaskRequest,
  type PackTaskScrubber,
  readRetainedRunBundle,
} from './index.js';
import { fixtureBundleStore } from './retained.test-support.js';

const ATTEMPT = '0a12b545-39e1-4190-893c-428ebf86f6e2';
const SESSION = '5b0c1f2e-7a55-4f0a-9f0e-2f4f4f0f9b11';

/** The real rules live in the trace scrubber; this one shows where the packer applies them. */
const scrubber: PackTaskScrubber = {
  text: (content) =>
    content.includes('REFUSE-ME')
      ? { text: '', refused: 'credential' }
      : { text: content.replaceAll('alice', 'user') },
  name: (name) =>
    name.includes('REFUSE-ME')
      ? { text: name, refused: 'credential' }
      : { text: name.replaceAll('alice', 'user') },
};

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args],
    {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: '2026-12-01T00:00:00Z',
        GIT_COMMITTER_DATE: '2026-12-01T00:00:00Z',
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

const signal = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({
    status: 'complete',
    timestamp: '2026-12-02T00:00:00.000Z',
    outcome: 'success',
    disposition: 'fixed',
    unknownField: 'dropped',
    ...fields,
  });

const handoff = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({
    attemptId: ATTEMPT,
    project: 'demo-farm',
    repo: 'owner/repo',
    flow: 'dev',
    startedAt: '2026-12-01T10:00:00.000Z',
    task: { title: 'Demo work', ticket: 'DEMO-1', acceptanceCriteria: ['It works'] },
    ...fields,
  });

/** The run record inside an archive. */
function packedRun(t: TestContext, outputPath: string, runId: string): Run {
  const unpacked = unpackFarmrunArchive(outputPath);
  t.after(() => rmSync(path.dirname(unpacked), { recursive: true, force: true }));
  return JSON.parse(readFileSync(path.join(unpacked, 'runs', `${runId}.json`), 'utf8'));
}

interface Fixture {
  root: string;
  repo: string;
  taskDir: string;
  write(file: string, content: string | Buffer): void;
  pack(overrides?: Partial<PackTaskRequest>): ReturnType<typeof packTask>;
}

/** A branch with one commit on top of `origin/main`. */
function commitWork(repo: string): void {
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git(repo, 'switch', '-qc', 'feat/demo');
  writeFileSync(path.join(repo, 'a.txt'), 'b\n');
  git(repo, 'commit', '-qam', 'work');
}

function fixture(t: TestContext, checkout = true): Fixture {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'pack-task-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'checkout');
  const taskDir = path.join(repo, 'temp', 'tasks', 'dev', 'demo');
  const write = (file: string, content: string | Buffer) => {
    const target = path.join(taskDir, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  mkdirSync(repo, { recursive: true });
  if (checkout) commitWork(repo);

  write('TASK.md', '# Demo\n\n## Description\n\nFix it for alice.\n\n## Notes\n\nNo.\n');
  write('CHECKLIST.md', '- [x] 1. Done\n');
  write('mark', '#!/bin/sh\n');
  write('SIGNAL.json', signal());
  write('inputs/handoff.json', handoff());
  write('artifacts/pr-description.md', `See ${taskDir}/artifacts and ${repo}/a.txt\n`);
  write(
    'artifacts/acceptance-status.json',
    JSON.stringify({
      schemaVersion: 2,
      recipeRunId: 'recipe-run',
      recording: {
        status: 'complete',
        segments: [{ videoPath: 'videos/a.mp4', videoDigest: `sha256:${'a'.repeat(64)}` }],
      },
      criteria: [
        {
          id: 'AC-1',
          text: 'It works',
          kind: 'acceptance',
          proofMode: 'state',
          verdict: 'proven',
          evidence: [],
          recipeNodes: ['form'],
          assertionIndices: [0],
          moments: [],
        },
      ],
    }),
  );
  write('artifacts/review.html', '<h1>Review</h1>\n');
  write('artifacts/recipe-runs/one/summary.json', '{"status":"pass"}\n');
  write('artifacts/live-cost.json', '{"runner":"claude","model":"m","costUsd":1.5,"turns":3}');
  write('artifacts/shot.png', Buffer.from([0x89, 0x50, 0, 1]));
  return {
    root,
    repo,
    taskDir,
    write,
    pack: (overrides) =>
      packTask({ taskDir, outputPath: path.join(root, 'out.farmrun'), scrubber, ...overrides }),
  };
}

function gatewayRoot(root: string, name: string): string {
  const target = path.join(root, name);
  mkdirSync(path.join(target, 'scripts'), { recursive: true });
  mkdirSync(path.join(target, 'services', 'gateway'), { recursive: true });
  writeFileSync(path.join(target, 'CLAUDE.md'), '# farmslot\n');
  writeFileSync(path.join(target, 'scripts', 'dev.sh'), '#!/bin/bash\n');
  writeFileSync(path.join(target, 'services', 'gateway', 'package.json'), '{}\n');
  return target;
}

const readRun = (farm: string, id: string): Run =>
  JSON.parse(readFileSync(path.join(farm, '.runs', `${id}.json`), 'utf8'));
const runFiles = (farm: string) =>
  readdirSync(path.join(farm, '.runs')).filter(
    (file) => /^[\w-]+\.json$/.test(file) && file !== 'bundle-store.json',
  );

test('a finished task packs as a run record built from known fields', (t) => {
  const { repo, pack } = fixture(t);
  const { manifest, outputPath, runId, missingData, unscannedMedia } = pack();
  const unpacked = unpackFarmrunArchive(outputPath);
  t.after(() => rmSync(path.dirname(unpacked), { recursive: true, force: true }));
  const run: Run = JSON.parse(readFileSync(path.join(unpacked, 'runs', `${runId}.json`), 'utf8'));

  assert.equal(manifest.version, RUN_BUNDLE_VERSION);
  assert.equal(manifest.source.farmslotRoot, 'skill-only');
  assert.deepEqual(manifest.runs[0]?.origin, {
    kind: 'skill-only',
    attemptId: ATTEMPT,
    repo: 'owner/repo',
    baseSha: git(repo, 'rev-parse', 'origin/main'),
    headSha: git(repo, 'rev-parse', 'HEAD'),
  });
  assert.equal(run.status, 'done');
  assert.equal(run.branch, 'feat/demo');
  assert.equal(run.ticketData?.description, 'Fix it for user.');
  assert.equal(run.metrics.costEstimate, 1.5);
  assert.deepEqual(validateAcceptanceStatusLedger(run.completionAcceptance), []);
  assert.equal(run.output?.reportPath, 'artifacts/pr-description.md');
  assert.equal(JSON.stringify(run).includes('unknownField'), false);
  assert.equal(
    readFileSync(path.join(unpacked, 'tasks', runId, 'artifacts/pr-description.md'), 'utf8'),
    'See <task>/artifacts and <repo>/a.txt\n',
  );
  assert.equal(existsSync(path.join(unpacked, 'tasks', runId, 'mark')), false);
  assert.equal(unscannedMedia, 1);
  assert.deepEqual(missingData, [
    'missing:artifacts/learnings.md',
    'scrubbed:TASK.md',
    'scrubbed:artifacts/pr-description.md',
  ]);
  for (const artifact of run.output?.artifactManifest ?? [])
    assert.equal(
      artifact.sha256,
      sha256File(path.join(unpacked, 'tasks', runId, artifact.path)),
      artifact.path,
    );
});

test('packing an unchanged task gives the same bundle id; a changed repo does not', async (t) => {
  const { pack, write } = fixture(t);
  const first = pack().manifest;
  await new Promise((resolve) => setTimeout(resolve, 5));
  const again = pack().manifest;
  assert.equal(again.bundleId, first.bundleId);
  assert.notEqual(again.exportedAt, first.exportedAt);
  assert.notEqual(pack({ repo: 'owner/other' }).manifest.bundleId, first.bundleId);
  write('artifacts/learnings.md', 'new\n');
  assert.notEqual(pack().manifest.bundleId, first.bundleId);
});

test('commits after the task, and uncommitted work, are not recorded as its head', (t) => {
  const { repo, pack, write } = fixture(t);
  writeFileSync(path.join(repo, 'a.txt'), 'dirty\n');
  const dirty = pack();
  assert.ok(dirty.missingData.includes('git-dirty'));
  assert.equal(dirty.manifest.runs[0]?.origin?.headSha, null);
  assert.ok(dirty.manifest.runs[0]?.origin?.baseSha);

  write('SIGNAL.json', '{"status":"blocked","timestamp":"2026-11-30T00:00:00Z","reason":"No key"}');
  const moved = pack();
  assert.ok(moved.missingData.includes('git-moved'));
  assert.equal(moved.manifest.runs[0]?.origin?.baseSha, null);
});

test('a refused task leaves no file', async (t) => {
  const cases: [string, (task: Fixture) => void, RegExp][] = [
    ['running', ({ write }) => write('SIGNAL.json', '{"status":"running"}'), /mark complete/],
    ['broken signal', ({ write }) => write('SIGNAL.json', '{"status":'), /SIGNAL\.json is not/],
    ['credential name', ({ write }) => write('REFUSE-ME.txt', 'x'), /matches credential/],
    ['credential text', ({ write }) => write('notes.md', 'REFUSE-ME'), /notes\.md matches/],
    ['equal names', ({ write }) => (write('alice.md', 'x'), write('user.md', 'x')), /both become/],
    [
      'link',
      ({ taskDir }) => symlinkSync('/etc/hosts', path.join(taskDir, 'link')),
      /symbolic link/,
    ],
    [
      'gateway task',
      ({ write }) => write('inputs/handoff.json', '{"surface":"farmslot"}'),
      /runs export/,
    ],
    ['bad ledger', ({ write }) => write('artifacts/acceptance-status.json', '{}'), /ledger/],
    ['bad cost', ({ write }) => write('artifacts/live-cost.json', '{"costUsd":"1"}'), /costUsd/],
    [
      'credential attempt id',
      ({ write }) => write('inputs/handoff.json', handoff({ attemptId: 'REFUSE-ME' })),
      /attemptId/,
    ],
    [
      'credential project',
      ({ write }) => write('inputs/handoff.json', handoff({ project: 'REFUSE-ME' })),
      /private name/,
    ],
    ['bad runner', ({ write }) => write('artifacts/live-cost.json', '{"runner":3}'), /runner/],
    ['null outcome', ({ write }) => write('SIGNAL.json', signal({ outcome: null })), /outcome/],
    ['bad outcome', ({ write }) => write('SIGNAL.json', signal({ outcome: 'ok' })), /outcome/],
    [
      'bad checklist event',
      ({ write }) =>
        write('SIGNAL.json', signal({ checklistTiming: { schemaVersion: 1, events: [{}] } })),
      /events\[0\]\.stepNumber/,
    ],
    [
      'unreadable file',
      ({ taskDir }) => chmodSync(path.join(taskDir, 'artifacts/review.html'), 0),
      /^Error: Refusing to pack: open failed with EACCES on artifacts\/review\.html\.$/,
    ],
    ['no checklist', ({ taskDir }) => rmSync(path.join(taskDir, 'CHECKLIST.md')), /CHECKLIST/],
  ];
  for (const [name, change, message] of cases)
    await t.test(name, (sub) => {
      const task = fixture(sub, false);
      change(task);
      assert.throws(() => task.pack(), message);
      assert.deepEqual(readdirSync(task.root), ['checkout']);
    });
  const task = fixture(t, false);
  assert.throws(
    () => task.pack({ outputPath: path.join(task.taskDir, 'out.farmrun') }),
    /inside the task directory/,
  );
});

test('imports of one pack make one run, and a changed task makes another', async (t) => {
  const { root, pack, write } = fixture(t, false);
  const farm = gatewayRoot(root, 'farm');
  const retentionStore = await fixtureBundleStore(farm);
  const load = (bundlePath: string, mode: 'seed' | 'reference-only' | 'mirror' = 'seed') =>
    importBundle({ farmslotRoot: farm, bundlePath, mode, retentionStore });

  const packed = pack().outputPath;
  await assert.rejects(load(packed, 'mirror'), /no gateway owned the id/);
  const [seed, readOnly] = await Promise.all([load(packed), load(packed, 'reference-only')]);
  assert.deepEqual(seed.importedRunIds, readOnly.importedRunIds);
  assert.equal([seed, readOnly].filter((result) => result.existingRunIds).length, 1);
  assert.equal(runFiles(farm).length, 1);
  const first = readRun(farm, seed.importedRunIds[0]!);
  assert.ok(isSkillOnlyRun(first));
  assert.equal(first.familyId, first.id);
  assert.equal(
    path.dirname(first.taskFile!),
    path.join(farm, '.sandbox', 'imported', 'tasks', first.id),
  );

  // The image moves from the task copy to the retained bundle.
  assert.deepEqual(first.output?.retentionMissingData, []);
  assert.equal(existsSync(path.join(path.dirname(first.taskFile!), 'artifacts/shot.png')), false);
  const retained = await readRetainedRunBundle(retentionStore, first.artifactBundle!, first.id);
  assert.ok(existsSync(path.join(retained.directory, `tasks/${first.id}/artifacts/shot.png`)));

  const before = readFileSync(first.taskFile!, 'utf8');
  write('TASK.md', '# Changed\n\n## Description\n\nOther.\n');
  const changed = await load(pack({ outputPath: path.join(root, 'changed.farmrun') }).outputPath);
  assert.equal(changed.existingRunIds, undefined);
  assert.equal(runFiles(farm).length, 2);
  assert.equal(readFileSync(first.taskFile!, 'utf8'), before);

  // Deleting the run is how an operator imports again, in either mode.
  rmSync(path.join(farm, '.runs', `${first.id}.json`));
  const again = await load(packed, 'reference-only');
  assert.equal(again.existingRunIds, undefined);
  assert.equal(readRun(farm, again.importedRunIds[0]!).readOnly, true);
  rmSync(path.join(farm, '.runs', `${again.importedRunIds[0]}.json`));
  assert.deepEqual((await load(packed)).importedRunIds, [first.id]);
});

test('an exported import keeps its origin, and its transcript goes to the session archive', async (t) => {
  const { root, pack } = fixture(t, false);
  const transcript = path.join(root, 'session.jsonl');
  writeFileSync(
    transcript,
    `${JSON.stringify({ type: 'user', sessionId: SESSION, message: { role: 'user', content: 'hi alice' } })}\n`,
  );
  const packed = pack({ transcriptPath: transcript });
  const source = gatewayRoot(root, 'source');
  const imported = await importBundle({
    farmslotRoot: source,
    bundlePath: packed.outputPath,
    mode: 'seed',
    retentionStore: await fixtureBundleStore(source),
  });
  const run = readRun(source, imported.importedRunIds[0]!);
  const archive = run.agentContexts?.[0]?.runnerSessionArchives?.[0];
  assert.equal(archive?.sessionKey, SESSION);
  assert.equal(archive?.runner, 'claude');
  assert.equal(archive?.originalPath, undefined);
  const saved = path.join(source, '.runs', archive!.relativeDir!, 'transcript.jsonl');
  assert.match(readFileSync(saved, 'utf8'), /hi user/);
  assert.equal(sha256File(saved), archive?.sha256);

  const outputPath = path.join(root, 'exported.farmrun');
  await exportRunsToBundle({
    farmslotRoot: source,
    outputPath,
    profile: 'reference',
    runIds: [run.id],
  });
  const target = gatewayRoot(root, 'target');
  const second = await importBundle({
    farmslotRoot: target,
    bundlePath: outputPath,
    mode: 'seed',
    retentionStore: await fixtureBundleStore(target),
  });
  assert.deepEqual(
    readRun(target, second.importedRunIds[0]!).importProvenance?.origin,
    packed.manifest.runs[0]?.origin,
  );
  await assert.rejects(
    async () => pack({ transcriptPath: path.join(root, 'out.farmrun') }),
    /transcript/,
  );
});

test('format words and checklist fields survive, and unknown ledger data does not', (t) => {
  const { pack, write } = fixture(t, false);
  const events = [
    { stepNumber: 1, label: 'One', checkedAt: '2026-12-01T11:00:00.000Z', caller: 42, extra: 1 },
  ];
  const outOfOrder = [{ stepNumber: 1, checkedAt: '2026-12-01T11:00:00.000Z', after: 2 }];
  write('SIGNAL.json', signal({ checklistTiming: { schemaVersion: 1, events, outOfOrder } }));
  write(
    'artifacts/acceptance-status.json',
    JSON.stringify({
      schemaVersion: 1,
      recording: { status: { private: 'x' }, segments: [] },
      criteria: [
        {
          id: 'AC-1',
          text: 'It works',
          verdict: 'proven',
          evidence: [],
          recipeNodes: [],
          updatedAt: '2026-12-01T11:00:00.000Z',
          kind: { private: 'x' },
          moments: [null],
        },
      ],
    }),
  );
  // This machine's user is called after words of the run format.
  const words = (text: string) => text.replace(/\b(?:runner|manual|success|proven)\b/g, 'user');
  const named: PackTaskScrubber = {
    text: (content) => ({ text: words(content) }),
    name: (name) => ({ text: words(name) }),
  };
  const { outputPath, runId } = pack({ scrubber: named });
  const run = packedRun(t, outputPath, runId);
  assert.equal(run.metrics.runner, 'claude');
  assert.equal(run.metrics.outcome, 'success');
  assert.equal(run.ticketData?.source, 'manual');
  assert.equal(run.completionAcceptance?.criteria[0]?.verdict, 'proven');
  assert.equal(JSON.stringify(run.completionAcceptance).includes('private'), false);
  assert.deepEqual(run.metrics.checklistTiming?.events, [
    { stepNumber: 1, label: 'One', checkedAt: '2026-12-01T11:00:00.000Z', caller: 42 },
  ]);
  assert.deepEqual(run.metrics.checklistTiming?.outOfOrder, outOfOrder);
});

test('an import that stopped before its media was retained is finished by the next one', async (t) => {
  const { root, pack } = fixture(t, false);
  const farm = gatewayRoot(root, 'farm');
  const retentionStore = await fixtureBundleStore(farm);
  const bundlePath = pack().outputPath;
  const load = () => importBundle({ farmslotRoot: farm, bundlePath, mode: 'seed', retentionStore });
  const id = (await load()).importedRunIds[0]!;
  const live = path.join(farm, '.runs', `${id}.json`);
  const archived = path.join(farm, '.runs', 'archive', `${id}.json`);
  const retainedImage = async (run: Run) =>
    path.join(
      (await readRetainedRunBundle(retentionStore, run.artifactBundle!, id)).directory,
      `tasks/${id}/artifacts/shot.png`,
    );

  for (const record of [live, archived]) {
    // What a stopped import leaves: the run lists its image as missing, and the task copy has it.
    // Housekeeping has since removed the capture's own state.
    const run = readRun(farm, id);
    const payload = await retainedImage(run);
    const bytes = readFileSync(payload);
    rmSync(payload, { force: true });
    writeFileSync(path.join(path.dirname(run.taskFile!), 'artifacts/shot.png'), bytes);
    rmSync(path.join(farm, '.runs', 'bundle-intents'), { recursive: true });
    run.output!.retentionMissingData = ['missing:artifacts/shot.png'];
    rmSync(live);
    mkdirSync(path.dirname(record), { recursive: true });
    writeFileSync(record, JSON.stringify(run));

    const resumed = await load();
    assert.deepEqual(resumed.importedRunIds, [id]);
    assert.equal(resumed.existingRunIds, undefined);
    const finished: Run = JSON.parse(readFileSync(record, 'utf8'));
    assert.deepEqual(finished.output?.retentionMissingData, []);
    assert.deepEqual(readFileSync(await retainedImage(finished)), bytes);
    assert.deepEqual((await load()).existingRunIds, [id]);
  }
  assert.equal(existsSync(live), false);
});

test('a path in a text still names its file after both are scrubbed', (t) => {
  const { pack, write } = fixture(t, false);
  write('artifacts/alice_shot.png', Buffer.from([0x89, 0x50, 0, 2]));
  write('artifacts/alice/log.txt', 'x\n');
  const evidence = ['artifacts/alice_shot.png', 'artifacts/alice/log.txt'];
  write('SIGNAL.json', signal({ evidence: { artifacts: evidence } }));
  write('artifacts/review.html', `<img src="alice_shot.png"> by alice_shot\n`);
  const { outputPath, runId, manifest } = pack({
    scrubber: {
      text: (content) => ({ text: content.replaceAll('alice', '[REDACTED:username]') }),
      name: (name) => ({ text: name.replaceAll('alice', 'REDACTED-username') }),
    },
  });
  const named = packedRun(t, outputPath, runId).metrics.terminalEvidence?.artifacts ?? [];
  assert.equal(named.length, 2);
  for (const file of named) assert.ok(manifest.entries[`tasks/${runId}/${file}`], file);
  const unpacked = unpackFarmrunArchive(outputPath);
  t.after(() => rmSync(path.dirname(unpacked), { recursive: true, force: true }));
  assert.match(
    readFileSync(path.join(unpacked, 'tasks', runId, 'artifacts/review.html'), 'utf8'),
    /src="REDACTED-username_shot\.png"/,
  );
});

test('a bundle cannot import a trial link, lose its task files or hide a failure', async (t) => {
  const { root, pack, write } = fixture(t, false);
  write('SIGNAL.json', signal({ status: 'blocked', reason: 'No key', disposition: undefined }));
  const packed = pack();
  const forge = (name: string, change: (run: Run, entries: Record<string, unknown>) => void) => {
    const unpacked = unpackFarmrunArchive(packed.outputPath);
    t.after(() => rmSync(path.dirname(unpacked), { recursive: true, force: true }));
    const manifest = structuredClone(packed.manifest);
    const runPath = `runs/${packed.runId}.json`;
    const run: Run = JSON.parse(readFileSync(path.join(unpacked, runPath), 'utf8'));
    change(run, manifest.entries);
    const content = JSON.stringify(run);
    writeFileSync(path.join(unpacked, runPath), content);
    manifest.entries[runPath] = {
      path: runPath,
      sha256: sha256Text(content),
      bytes: Buffer.byteLength(content),
    };
    writeBundleManifest(unpacked, JSON.stringify(manifest));
    const target = path.join(root, `${name}.farmrun`);
    packFarmrunDirectory(unpacked, target);
    return target;
  };
  const load = async (name: string, bundlePath: string) => {
    const farm = gatewayRoot(root, name);
    const retentionStore = await fixtureBundleStore(farm);
    const result = await importBundle({
      farmslotRoot: farm,
      bundlePath,
      mode: 'reference-only',
      retentionStore,
    });
    return readRun(farm, result.importedRunIds[0]!);
  };
  const linked = forge('linked', (run) => {
    run.engineState = {
      evalExperiment: { experimentManifestPath: '/tmp/x' },
    } as Run['engineState'];
  });
  const run = await load('linked-farm', linked);
  assert.equal(run.engineState?.evalExperiment, undefined);
  assert.equal(run.status, 'failed');
  assert.equal(run.metrics.disposition, 'blocked');

  const empty = forge('empty', (_, entries) => {
    for (const key of Object.keys(entries)) if (key.startsWith('tasks/')) delete entries[key];
  });
  await assert.rejects(load('empty-farm', empty), /no task files/);
  assert.equal(existsSync(path.join(root, 'empty-farm/.sandbox/imported')), false);
});
