import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { createRun, deleteRun, updateRun } from '../runs/store.js';

import {
  buildDescriptionCheckSection,
  descriptionCheckFindings,
  type DescriptionCheckInput,
} from './description-check.js';
import { REVIEW_EVIDENCE_MANIFEST_SCOPE_RULE } from './static-review-execution.js';
import { expandReviewTemplate } from './templates.js';

const execFileAsync = promisify(execFile);

// TAT-4031's shape: the surface is kept and hidden behind a flag.
const HIDE_BEHIND_FLAG = [
  'diff --git a/src/Home.tsx b/src/Home.tsx',
  '--- a/src/Home.tsx',
  '+++ b/src/Home.tsx',
  '@@ -10 +10 @@',
  '-      <SwapBanner />',
  "+      {isFeatureEnabled('hideSwapBanner') ? null : <SwapBanner />}",
].join('\n');

const REAL_REMOVAL = [
  'diff --git a/src/SwapBanner.tsx b/src/SwapBanner.tsx',
  'deleted file mode 100644',
  '--- a/src/SwapBanner.tsx',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-export const SwapBanner = () => null;',
].join('\n');

const BOTH_STATES = {
  before_after_pairs: [
    { label: 'Home, flag off: banner unchanged', before: 'off-before.png', after: 'off-after.png' },
    { label: 'Home, flag on: banner hidden', before: 'on-before.png', after: 'on-after.png' },
  ],
};

function input(overrides: Partial<DescriptionCheckInput>): DescriptionCheckInput {
  return {
    description: '## Summary\nHide the swap banner behind the hideSwapBanner flag.',
    commitSubjects: ['feat: hide the swap banner behind a flag'],
    diff: HIDE_BEHIND_FLAG,
    evidenceManifest: BOTH_STATES,
    ...overrides,
  };
}

test('a description claiming a removal against a diff that hides it is a finding', () => {
  const findings = descriptionCheckFindings(
    input({ description: '## Removed surfaces\nRemoved the swap banner from Home.' }),
  );
  assert.deepEqual(
    findings.map((finding) => finding.code),
    ['DESCRIPTION_CLAIM_NOT_IN_DIFF'],
  );
  assert.match(findings[0]!.detail, /"## Removed surfaces"/);
  assert.match(findings[0]!.detail, /behind a flag/);
});

test('a commit subject claiming a removal the diff does not make is a finding', () => {
  const findings = descriptionCheckFindings(
    input({ commitSubjects: ['feat: strip the swap banner'], diff: '+// comment only' }),
  );
  assert.equal(findings[0]?.code, 'DESCRIPTION_CLAIM_NOT_IN_DIFF');
  assert.match(findings[0]!.detail, /commit subject/);
});

test('a flag change with evidence for one state only is a finding', () => {
  const findings = descriptionCheckFindings(
    input({ evidenceManifest: { before_after_pairs: [BOTH_STATES.before_after_pairs[1]] } }),
  );
  assert.deepEqual(
    findings.map((finding) => finding.code),
    ['FLAG_STATE_EVIDENCE_MISSING'],
  );
  assert.match(findings[0]!.detail, /"flag off"/);
  assert.doesNotMatch(findings[0]!.detail, /"flag on"/);
  assert.match(
    descriptionCheckFindings(input({ evidenceManifest: null }))[0]!.detail,
    /"flag off" or "flag on"/,
  );
});

test('a pair missing its after shot does not cover its state', () => {
  const findings = descriptionCheckFindings(
    input({
      evidenceManifest: {
        before_after_pairs: [
          { label: 'flag off', before: 'off-before.png' },
          BOTH_STATES.before_after_pairs[1],
        ],
      },
    }),
  );
  assert.equal(findings[0]?.code, 'FLAG_STATE_EVIDENCE_MISSING');
});

test('an accurate description with both flag states, and a real removal, are clean', () => {
  assert.deepEqual(descriptionCheckFindings(input({})), []);
  assert.deepEqual(
    descriptionCheckFindings(
      input({
        description: 'Remove the unused swap banner.',
        commitSubjects: ['chore: remove the swap banner'],
        diff: REAL_REMOVAL,
        evidenceManifest: null,
      }),
    ),
    [],
  );
});

test('the section names the findings and says when the pre-check could not run', () => {
  const withFinding = buildDescriptionCheckSection({
    repo: '/repo',
    taskDir: 'tasks/t1',
    baseBranch: 'main',
    preCheck: [{ code: 'FLAG_STATE_EVIDENCE_MISSING', detail: 'no flag off pair.' }],
  });
  assert.match(withFinding, /^## Description and evidence check/);
  assert.match(withFinding, /--src-prefix=a\/.*origin\/main\.\.\.HEAD/);
  assert.match(withFinding, /cat tasks\/t1\/artifacts\/pr-description\.md/);
  assert.ok(withFinding.includes(REVIEW_EVIDENCE_MANIFEST_SCOPE_RULE));
  assert.match(withFinding, /- `FLAG_STATE_EVIDENCE_MISSING`: no flag off pair\./);
  for (const code of [
    'DESCRIPTION_CLAIM_NOT_IN_DIFF',
    'DIFF_CHANGE_NOT_DESCRIBED',
    'FLAG_STATE_EVIDENCE_MISSING',
  ]) {
    assert.match(withFinding, new RegExp(`- \`${code}\`:`));
  }
  assert.match(
    buildDescriptionCheckSection({
      repo: '/repo',
      taskDir: 't',
      baseBranch: 'main',
      preCheck: { unavailable: 'could not read the diff against origin/main' },
    }),
    /- Not run: could not read the diff against origin\/main\./,
  );
});

async function git(repo: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [
    '-C',
    repo,
    '-c',
    'user.name=Farmslot Test',
    '-c',
    'user.email=farmslot-test@example.invalid',
    ...args,
  ]);
  return stdout.trim();
}

test('the rendered review runs the pre-check on the slot checkout', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'farmslot-description-check-'));
  const origin = path.join(root, 'origin.git');
  const repo = path.join(root, 'repo');
  const taskDir = 'temp/tasks/description-check';
  const run = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: 'farmslot-farm',
    ticketOrPr: 'TAT-4031-LIKE',
    runner: 'claude',
  });
  t.after(async () => {
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
    await rm(root, { recursive: true, force: true });
  });
  await execFileAsync('git', ['init', '-q', '--bare', '--initial-branch=main', origin]);
  await execFileAsync('git', ['clone', '-q', origin, repo]);
  await mkdir(path.join(repo, 'src'), { recursive: true });
  await writeFile(path.join(repo, 'src/Home.tsx'), 'export const Home = () => <SwapBanner />;\n');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-q', '-m', 'base');
  await git(repo, 'push', '-q', 'origin', 'HEAD:main');
  await git(repo, 'checkout', '-q', '-b', 'feat/tat-4031');
  await writeFile(
    path.join(repo, 'src/Home.tsx'),
    "export const Home = () => (isFeatureEnabled('hideSwapBanner') ? null : <SwapBanner />);\n",
  );
  await git(repo, 'commit', '-q', '-am', 'feat: strip the swap banner');
  await mkdir(path.join(repo, taskDir, 'artifacts'), { recursive: true });
  await writeFile(
    path.join(repo, taskDir, 'artifacts/pr-description.md'),
    '## Removed surfaces\n- Swap banner on Home\n',
  );
  await writeFile(
    path.join(repo, taskDir, 'artifacts/evidence-manifest.json'),
    JSON.stringify({ before_after_pairs: [BOTH_STATES.before_after_pairs[1]] }),
  );

  const baseSha = await git(repo, 'merge-base', 'origin/main', 'HEAD');
  const headSha = await git(repo, 'rev-parse', 'HEAD');
  updateRun(run.id, { worktreeHeadAtDispatch: 'd'.repeat(40) });
  const rendered = await expandReviewTemplate(
    {
      slotId: 'description-check',
      projectName: 'farmslot-farm',
      host: 'localhost',
      machine: 'description-check',
      remoteRepo: repo,
      platform: 'cli',
      session: 'description-check',
      resourceVars: {},
    } as never,
    taskDir,
    run.id,
    'static-code',
    undefined,
    {
      source: 'local-git',
      baseRef: 'origin/main',
      baseSha,
      headSha,
      capturedAt: new Date().toISOString(),
    },
  );
  const section = rendered.slice(rendered.indexOf('## Description and evidence check'));
  assert.match(section, /- `DESCRIPTION_CLAIM_NOT_IN_DIFF`: The description claims a removal/);
  assert.match(section, /- `FLAG_STATE_EVIDENCE_MISSING`: .*"flag off"/);
  assert.doesNotMatch(section, /Not run/);
  assert.ok(section.includes(`Recorded baseline: ${'d'.repeat(40)}`));
  assert.ok(section.includes(`Full publication merge base: ${baseSha}, selected head: ${headSha}`));
  // Run 936cad9f: a continuation run's recorded base is not the pre-change merge base, and
  // publication admits before evidence on that merge base (ADR-062), so review must too.
  assert.ok(
    section.includes(
      `Before evidence may also match the full publication merge base ${baseSha}, only when the selected attempt's clean git_ref is the publication head ${headSha}.`,
    ),
    section,
  );
  assert.match(section, /take precedence over project-pack git_ref and branch checks/);
  assert.match(section, /Project requirements for behavior and acceptance evidence still apply/);
});

test('a pre-check whose diff fails says Not run, never None found', async (t) => {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'farmslot-description-check-nobase-'));
  const run = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: 'farmslot-farm',
    ticketOrPr: 'NO-BASE',
    runner: 'claude',
  });
  t.after(async () => {
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
    await rm(repo, { recursive: true, force: true });
  });
  await execFileAsync('git', ['init', '-q', repo]);
  await writeFile(path.join(repo, 'README.md'), 'no origin, so no origin/main\n');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-q', '-m', 'feat: strip everything');

  const rendered = await expandReviewTemplate(
    {
      slotId: 'description-check-nobase',
      projectName: 'farmslot-farm',
      host: 'localhost',
      machine: 'description-check',
      remoteRepo: repo,
      platform: 'cli',
      session: 'description-check-nobase',
      resourceVars: {},
    } as never,
    'temp/tasks/description-check',
    run.id,
    'static-code',
  );
  assert.match(rendered, /- Not run: could not read the diff against origin\/main\./);
  assert.doesNotMatch(rendered, /None found/);
});

test('review criteria from the task ledger are appended to the review document only when present', async (t) => {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'farmslot-review-criteria-'));
  const taskDir = 'temp/tasks/review-criteria';
  const run = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: 'farmslot-farm',
    ticketOrPr: 'REVIEW-CRITERIA',
    runner: 'claude',
  });
  const ticket = (acceptanceCriteria: string[]) =>
    updateRun(run.id, {
      ticketData: {
        source: 'manual',
        title: 'Review criteria',
        description: '',
        acceptanceCriteria,
        affectedArea: '',
        stepsToReproduce: [],
        screenshots: [],
        labels: [],
      },
    });
  ticket(['The counter is one.', 'The change is easy to revert.']);
  t.after(async () => {
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
    await rm(repo, { recursive: true, force: true });
  });
  const render = () =>
    expandReviewTemplate(
      {
        slotId: 'review-criteria',
        projectName: 'farmslot-farm',
        host: 'localhost',
        machine: 'review-criteria',
        remoteRepo: repo,
        platform: 'cli',
        session: 'review-criteria',
        resourceVars: {},
      } as never,
      taskDir,
      run.id,
      'static-code',
    );
  const heading = '## Criteria checked in this review';
  const citations = '## Acceptance proof citations';
  const unrecorded = await render();
  assert.doesNotMatch(unrecorded, new RegExp(heading));
  // Registered criteria need cited proof even when the run recorded no ledger.
  assert.match(unrecorded.split(citations)[1] ?? '', /report each of these as a `major` finding/);
  assert.doesNotMatch(unrecorded, /Recorded by the engine/);
  await mkdir(path.join(repo, taskDir, 'artifacts'), { recursive: true });
  const row = (id: string, text: string, proofMode: string) => ({
    id,
    text,
    proofMode,
    kind: 'acceptance',
    verdict: 'awaiting-review',
    evidence: [],
    recipeNodes: [],
    assertionIndices: [],
    moments: [],
  });
  const ledgerText = (criteria: (ReturnType<typeof row> & { evidenceClass?: string })[]) =>
    JSON.stringify({
      schemaVersion: 2,
      recipeRunId: 'recipe-run-1',
      recording: { status: 'not-required', segments: [] },
      criteria,
    });
  const ledger = path.join(repo, taskDir, 'artifacts/acceptance-status.json');
  await writeFile(ledger, ledgerText([row('AC-1', 'The counter is one.', 'state')]));
  assert.doesNotMatch(await render(), new RegExp(heading));
  await writeFile(
    ledger,
    ledgerText([
      row('AC-1', 'The counter is one.', 'state'),
      row('AC-2', 'The change is easy to revert.', 'review'),
    ]),
  );
  const section = (await render()).split(heading)[1] ?? '';
  assert.match(section, /whole change at the current head, including on a continuation review/);
  assert.match(section, /only a new commit clears a finding/);
  assert.match(section, /^- AC-2: The change is easy to revert\.$/m);
  assert.doesNotMatch(section, /AC-1/);
  await writeFile(
    ledger,
    ledgerText([
      {
        ...row('AC-1', 'The counter is one.', 'state'),
        verdict: 'proven',
        evidenceClass: 'tests_only',
      },
    ]),
  );
  const cited = (await render()).split(citations)[1] ?? '';
  assert.match(cited, /^- AC-1: proven, evidence class tests_only, nodes none$/m);
  assert.match(cited, /`app\.status`.*`hasTotals`/);
  // A ledger that exists but cannot be read fails the launch instead of hiding the criteria.
  await chmod(ledger, 0o000);
  await assert.rejects(render(), /Review artifact read failed/);
  // Without registered criteria there is nothing for the review to check, so nothing is read.
  ticket([]);
  assert.doesNotMatch(await render(), new RegExp(`${heading}|${citations}`));
});

test('task-provided recipe actions from the run summaries are listed with the finding rule', async (t) => {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'farmslot-review-task-actions-'));
  const taskDir = 'temp/tasks/review-task-actions';
  const run = createRun({
    flowType: 'dev',
    mode: 'autonomous',
    project: 'farmslot-farm',
    ticketOrPr: 'REVIEW-TASK-ACTIONS',
    runner: 'claude',
  });
  t.after(async () => {
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
    await rm(repo, { recursive: true, force: true });
  });
  const render = () =>
    expandReviewTemplate(
      {
        slotId: 'review-task-actions',
        projectName: 'farmslot-farm',
        host: 'localhost',
        machine: 'review-task-actions',
        remoteRepo: repo,
        platform: 'cli',
        session: 'review-task-actions',
        resourceVars: {},
      } as never,
      taskDir,
      run.id,
      'static-code',
    );
  const heading = '## Task-provided recipe actions';
  assert.doesNotMatch(await render(), new RegExp(heading));
  const summary = async (dir: string, body: Record<string, unknown>) => {
    await mkdir(path.join(repo, taskDir, 'artifacts', dir), { recursive: true });
    await writeFile(
      path.join(repo, taskDir, 'artifacts', dir, 'summary.json'),
      JSON.stringify({ status: 'pass', ...body }),
    );
  };
  await summary('recipe-baseline-run', {});
  assert.doesNotMatch(await render(), new RegExp(heading));
  await summary('recipe-runs/attempt-1', {
    taskActions: [
      { action: 'task.read_book', official: false, digest: 'sha256:task' },
      { action: 'ui.wait_for', official: true, shadows: ['metamask-harness'] },
    ],
  });
  await summary('qa/terminal/attempt-2', {
    taskActions: [{ action: 'terminal.perps.read_book', official: false, shadows: ['perps'] }],
  });
  const section = (await render()).split(heading)[1] ?? '';
  assert.match(
    section,
    /shadows an official or library action is a finding unless the report justifies it/,
  );
  assert.match(section, /^- `task\.read_book`$/m);
  assert.match(section, /^- `terminal\.perps\.read_book`: shadows perps$/m);
  assert.match(
    section,
    /^- `ui\.wait_for`: redeclares an official action; shadows metamask-harness$/m,
  );
  // A malformed or unreadable summary shows the check as not run instead of an empty list.
  await writeFile(path.join(repo, taskDir, 'artifacts/recipe-baseline-run/summary.json'), '{');
  assert.match((await render()).split(heading)[1] ?? '', /^Not checked: Unreadable run summary/m);
  await summary('recipe-baseline-run', {});
  await chmod(path.join(repo, taskDir, 'artifacts/qa/terminal/attempt-2/summary.json'), 0o000);
  assert.match(
    (await render()).split(heading)[1] ?? '',
    /^Not checked: Review artifact read failed/m,
  );
});
