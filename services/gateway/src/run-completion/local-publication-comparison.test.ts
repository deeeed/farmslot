import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import '../core/private-pool.test-support.js';

import { poolDirectory } from '../core/config.js';
import { createRun, deleteRun, getRun, updateRun } from '../runs/store.js';

import { localPublicationComparison } from './local-publication-comparison.js';
import { runCompletionPipeline } from './orchestrator.js';
import { captureRunOutput } from './output.js';
import { readCurrentPackageEvidence } from './package-evidence-manifest.js';
import { baselineFixture } from './recorded-publication-evidence.test-support.js';

test('a direct PR completion admits before evidence on the proven merge base', async (t) => {
  // A pr-complete run on an existing PR dispatches on the PR head, so it records no base
  // under it, and the direct complete step freezes no package comparison.
  const f = await baselineFixture(t, undefined, 'detached');
  const root = await mkdtemp(path.join(os.tmpdir(), 'direct-completion-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args],
      { cwd, encoding: 'utf8' },
    ).trim();
  const origin = path.join(root, 'origin.git');
  const repo = path.join(root, 'slot');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, repo);
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(repo, 'push', '-q', 'origin', 'HEAD:main');
  const mergeBase = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', '-b', f.run.branch!);
  await writeFile(path.join(repo, 'fix.txt'), 'fixed\n');
  git(repo, 'add', 'fix.txt');
  git(repo, 'commit', '-q', '-m', 'fix');
  const prHead = git(repo, 'rev-parse', 'HEAD');

  const slotId = `direct-completion-${path.basename(root)}`;
  const poolFile = path.join(poolDirectory(), `${slotId}.json`);
  await writeFile(
    poolFile,
    JSON.stringify({
      machine: 'direct-completion',
      project: 'baseline-proof',
      platform: 'ios',
      os: process.platform === 'darwin' ? 'darwin' : 'linux',
      host: 'localhost',
      ssh_user: 'tester',
      slots: [{ id: slotId, repo, session: 'slot' }],
    }),
  );
  t.after(() => rm(poolFile, { force: true }));
  await writeFile(
    path.join(f.taskDir, 'artifacts', f.baselineRoot, 'product-provenance.json'),
    JSON.stringify({ ...f.provenance, git_ref: mergeBase }),
  );
  // The selected attempt ran on the clean PR head, as 5e9b8d9f's did.
  const headDir = path.join(f.taskDir, 'artifacts', f.headRoot);
  await writeFile(
    path.join(headDir, 'product-provenance.json'),
    JSON.stringify({ ...f.provenance, git_ref: prHead, branch: f.run.branch }),
  );
  const headManifest = JSON.parse(
    await readFile(path.join(headDir, 'artifact-manifest.json'), 'utf8'),
  );
  headManifest.artifacts.push({
    path: 'product-provenance.json',
    type: 'json',
    category: 'system',
  });
  await writeFile(path.join(headDir, 'artifact-manifest.json'), JSON.stringify(headManifest));
  const run = createRun({ flowType: 'pr-complete', project: 'baseline-proof', ticketOrPr: '440' });
  t.after(async () => {
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
  });
  updateRun(run.id, {
    taskFile: f.run.taskFile,
    slotId,
    status: 'completing',
    branch: f.run.branch,
    preWorkBaseSha: prHead,
    worktreeHeadAtDispatch: prHead,
    recordedEvidenceContractVersion: 1,
  });
  await captureRunOutput(run.id, false, true);
  await assert.rejects(
    readCurrentPackageEvidence(getRun(run.id)!),
    /failed git_ref validation/,
    'no record of the run names the merge base',
  );
  const selections = () =>
    (getRun(run.id)!.output?.artifactManifest ?? [])
      .map((artifact) => artifact.path)
      .filter((file) => file.startsWith('artifacts/pr-package-evidence/'));
  assert.deepEqual(selections(), [], 'capture without the comparison freezes no selection');

  // The complete step passes no comparison; the pipeline resolves it, so capture admits the
  // before evidence and freezes its publication selection.
  await runCompletionPipeline(run.id, { skipRetrospective: true, suppressPrMutation: true });
  const [selection] = selections();
  assert.ok(selection, 'the direct completion froze a publication selection');
  assert.match(
    await readFile(path.join(f.taskDir, selection), 'utf8'),
    new RegExp(`"before":"${f.baselineRoot}/proof\\.png"`),
  );

  const { snapshot } = await localPublicationComparison(getRun(run.id)!, 'main');
  assert.equal(snapshot.source, 'local-git');
  assert.equal(snapshot.baseSha, mergeBase);
  assert.equal(snapshot.headSha, prHead);
  assert.equal(snapshot.mergeBaseProven, true);
  const current = await readCurrentPackageEvidence(getRun(run.id)!, snapshot);
  assert.equal(current.manifest?.before_after_pairs?.[0]?.before, `${f.baselineRoot}/proof.png`);
  assert.ok(
    current.inventory.some((entry) => entry.path === `artifacts/${f.baselineRoot}/proof.png`),
  );
});

test('a run without a slot resolves an unavailable comparison that admits nothing', async () => {
  const { snapshot, diffText } = await localPublicationComparison({ slotId: null }, 'main');
  assert.equal(snapshot.source, 'unavailable');
  assert.equal(snapshot.baseRef, 'origin/main');
  assert.equal(diffText, undefined);
});
