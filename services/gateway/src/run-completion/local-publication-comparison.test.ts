import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { mock, type TestContext } from 'node:test';

import type { ReviewDiffSnapshot } from '@farmslot/protocol';

import '../core/private-pool.test-support.js';

import { poolDirectory } from '../core/config.js';
import { startGitHubFixture } from '../integrations/github-test-fixtures.js';
import { createRun, deleteRun, getRun, updateRun } from '../runs/store.js';

import { baselineFixture } from './recorded-publication-evidence.test-support.js';

// The one stand-in: media upload to an artifacts repo and CDN no test can reach. It records the
// comparison it got and answers with URLs; every other stage is production code.
const artifacts = await import('./publication-artifacts.js');
const uploads: Array<{ comparison: ReviewDiffSnapshot | undefined; keys: string[] }> = [];
mock.module('./publication-artifacts.js', {
  namedExports: {
    ...artifacts,
    publishSelectedEvidence: async (
      ...[, , selection, , , comparison]: Parameters<typeof artifacts.publishSelectedEvidence>
    ) => {
      const keys = artifacts.expandPublicationEvidenceSelection(selection);
      uploads.push({ comparison, keys });
      return {
        selectedEvidenceKeys: keys,
        artifactUrls: new Map(
          keys.map((key) => [key.replace(/^artifacts\//u, ''), `https://media.invalid/${key}`]),
        ),
      };
    },
  },
});
const { completionPublicationComparison } = await import('./local-publication-comparison.js');
const { publishCompletionEvidenceAndBody, runCompletionPipeline } =
  await import('./orchestrator.js');
const { captureRunOutput } = await import('./output.js');
const { readCurrentPackageEvidence } = await import('./package-evidence-manifest.js');

const IDENTITY = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com'];
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', [...IDENTITY, ...args], { cwd, encoding: 'utf8' }).trim();

/** Run 5e9b8d9f: `pr-complete` on the PR head, before capture on the clean merge base. */
async function directCompletion(t: TestContext) {
  const f = await baselineFixture(t, undefined, 'detached');
  const root = await mkdtemp(path.join(os.tmpdir(), 'direct-completion-'));
  t.after(() => rm(root, { recursive: true, force: true }));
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
  const headDir = path.join(f.taskDir, 'artifacts', f.headRoot);
  await writeFile(
    path.join(headDir, 'product-provenance.json'),
    JSON.stringify({ ...f.provenance, git_ref: prHead, branch: f.run.branch }),
  );
  const manifestFile = path.join(headDir, 'artifact-manifest.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  manifest.artifacts.push({ path: 'product-provenance.json', type: 'json', category: 'system' });
  await writeFile(manifestFile, JSON.stringify(manifest));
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
  return { f, root, origin, repo, mergeBase, prHead, runId: run.id };
}

/** The local GitHub API fixture, and a `gh` on PATH that only answers the token read. */
async function githubPr(t: TestContext, body: string) {
  const edits: string[] = [];
  const github = await startGitHubFixture(async (request) => {
    const query = String((request.json as { query?: unknown } | undefined)?.query);
    if (request.path === '/graphql' && query.includes('PullRequestByNumber'))
      return { body: { data: { repository: { pullRequest: { id: 'PR_4242', body } } } } };
    if (request.path === '/repos/owner/repo/pulls/4242' && request.method === 'PATCH') {
      edits.push(String((request.json as { body?: unknown }).body));
      return { body: { html_url: 'https://github.com/owner/repo/pull/4242' } };
    }
    return { status: 500, body: { message: `Fixture refuses ${request.method} ${request.url}` } };
  });
  const bin = await mkdtemp(path.join(os.tmpdir(), 'direct-completion-gh-'));
  await writeFile(
    path.join(bin, 'gh'),
    '#!/bin/sh\nif [ "$1" = auth ] && [ "$2" = token ]; then printf fixture-token; exit 0; fi\nexit 97\n',
  );
  await chmod(path.join(bin, 'gh'), 0o700);
  const previous = { path: process.env.PATH, api: process.env.FARMSLOT_GITHUB_API_URL };
  process.env.PATH = `${bin}:${previous.path}`;
  process.env.FARMSLOT_GITHUB_API_URL = github.origin;
  t.after(async () => {
    process.env.PATH = previous.path;
    if (previous.api === undefined) delete process.env.FARMSLOT_GITHUB_API_URL;
    else process.env.FARMSLOT_GITHUB_API_URL = previous.api;
    await github.close();
    await rm(bin, { recursive: true, force: true });
  });
  return edits;
}

test('a direct completion freezes the before capture on the proven merge base', async (t) => {
  const d = await directCompletion(t);
  // A project config the completion can load; it names no CI repository, so no PR.
  const projects = path.join(d.root, 'projects');
  await mkdir(path.join(projects, 'baseline-proof'), { recursive: true });
  await writeFile(
    path.join(projects, 'baseline-proof', 'project.json'),
    '{"default_branch":"main"}',
  );
  const previous = process.env.FARMSLOT_PROJECTS_DIR;
  process.env.FARMSLOT_PROJECTS_DIR = projects;
  t.after(() => {
    if (previous === undefined) delete process.env.FARMSLOT_PROJECTS_DIR;
    else process.env.FARMSLOT_PROJECTS_DIR = previous;
  });
  const selections = () =>
    (getRun(d.runId)!.output?.artifactManifest ?? [])
      .map((artifact) => artifact.path)
      .filter((file) => file.startsWith('artifacts/pr-package-evidence/'));
  assert.deepEqual(selections(), [], 'capture without the comparison freezes no selection');

  // The complete step passes no comparison; the pipeline resolves one for capture.
  await runCompletionPipeline(d.runId, { skipRetrospective: true });
  const [selection] = selections();
  assert.ok(selection, 'the direct completion froze a publication selection');
  assert.match(
    await readFile(path.join(d.f.taskDir, selection), 'utf8'),
    new RegExp(`"before":"${d.f.baselineRoot}/proof\\.png"`),
  );
});

test('the PR body is written from the manifest the upload verified', async (t) => {
  const d = await directCompletion(t);
  const comparison = await completionPublicationComparison(getRun(d.runId)!, {}, null);
  // As the pipeline does first: capture with the comparison freezes the publication selection.
  await captureRunOutput(d.runId, false, true, { publicationComparison: comparison });
  const edits = await githubPr(t, 'Fix the stale account.\n');
  uploads.length = 0;
  await publishCompletionEvidenceAndBody(
    getRun(d.runId)!,
    'owner/repo',
    4242,
    d.prHead,
    comparison,
    async () => {},
  );
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].comparison?.baseSha, d.mergeBase);
  const before = `artifacts/${d.f.baselineRoot}/proof.png`;
  assert.ok(uploads[0].keys.includes(before), 'the before capture was published');
  assert.equal(edits.length, 1, 'the body was posted');
  assert.match(edits[0], new RegExp(`https://media\\.invalid/${before.replace('.', '\\.')}`));
});

test('a direct completion refreshes the base, resolves only its identity, and none without a PR', async (t) => {
  const d = await directCompletion(t);
  // main gains a commit the PR head then merges, but the reused slot's origin/main never saw it.
  git(d.repo, 'checkout', '-q', '-b', 'next', d.mergeBase);
  git(d.repo, 'commit', '-q', '--allow-empty', '-m', 'next');
  const newBase = git(d.repo, 'rev-parse', 'HEAD');
  git(d.repo, 'push', '-q', 'origin', 'next:main');
  git(d.repo, 'update-ref', 'refs/remotes/origin/main', d.mergeBase);
  git(d.repo, 'checkout', '-q', d.f.run.branch!);
  git(d.repo, 'merge', '-q', '--no-edit', 'next');
  const head = git(d.repo, 'rev-parse', 'HEAD');
  const run = getRun(d.runId)!;

  assert.equal(
    await completionPublicationComparison(run, { suppressPrMutation: true }, null),
    undefined,
  );
  assert.equal(git(d.repo, 'rev-parse', 'origin/main'), d.mergeBase, 'no PR, no fetch');
  const identity = await completionPublicationComparison(run, {}, null);
  assert.deepEqual(
    { ...identity, capturedAt: undefined },
    {
      source: 'local-git',
      baseRef: 'origin/main',
      baseSha: newBase,
      mergeBaseProven: true,
      headSha: head,
      capturedAt: undefined,
    },
    'the refreshed base, head and merge base only: no diff, hash or stats',
  );
  assert.equal(git(d.repo, 'rev-parse', 'origin/main'), newBase, 'the base was refreshed');

  const provenance = (root: string, gitRef: string) =>
    writeFile(
      path.join(d.f.taskDir, 'artifacts', root, 'product-provenance.json'),
      JSON.stringify({ ...d.f.provenance, git_ref: gitRef, branch: 'detached' }),
    );
  await provenance(d.f.headRoot, head);
  for (const [base, admitted] of [
    [newBase, true],
    [d.mergeBase, false],
  ] as const) {
    await provenance(d.f.baselineRoot, base);
    await captureRunOutput(d.runId, false, true, { publicationComparison: identity });
    const read = readCurrentPackageEvidence(getRun(d.runId)!, identity);
    if (admitted) await read;
    else await assert.rejects(read, /failed git_ref validation/, 'the stale base is refused');
  }
});
