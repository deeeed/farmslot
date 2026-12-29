import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  type DeterministicChecklistCheck,
  FLOW_STEPS,
  type HumanPublicationAdoptionReceipt,
  reviewDiffHash,
  type ReviewDiffSnapshot,
  reviewSnapshotIdentityText,
  type ReviewStatus,
  type Run,
  type RunAdoptPublishedPrParams,
  type RunGatePrerequisiteReason,
} from '@farmslot/protocol';

import { privatePool } from '../../core/private-pool.test-support.js';
import type { GitHubService, RestServiceOpts } from '../../integrations/github-client.js';

// The owned-slot tests below read this file's own slot row and project, never the runner's shared ones.
const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), 'adopt-slot-')));
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1', // What FARMSLOT_TEST_STATUS_FILE requires.
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1', // A replayed step waits for the test to run it.
  FARMSLOT_PROJECTS_DIR: path.join(scratch, 'projects'),
  FARMSLOT_TEST_STATUS_FILE: path.join(scratch, 'status.json'),
});
test.after(() => rm(scratch, { recursive: true, force: true }));
await import('../../runtime/mock-pty.test-support.js');
const { runAdoptPublishedPr } = await import('./adopt-published-pr.js');
const { continuationHold } = await import('./publication-adoption-continuation.js');
const { differingPatchFiles } = await import('./publication-content-match.js');
const { createRun, getRun, updateRun } = await import('../../runs/store.js');
const { makeReadyGatePackage, deleteTestRunIfPresent, retainRunFixture } =
  await import('../../run-engine/test-fixtures.js');
const { buildCIWatchChainedRunParams } = await import('../../run-engine/ci-watch-chain.js');
const { collectRunGateReadiness, RunGateNotReadyError } =
  await import('../../run-engine/gate-prerequisites.js');
const { executeFinalizeStep } = await import('../../run-engine/finalize-step.js');
const { latestResolvedHumanGateDecision } = await import('../../run-engine/decision-replay.js');
const { requiresPublicationApproval } = await import('../../run-engine/publication-policy.js');
const { adoptedPublicationContinuationRefusals } =
  await import('../../run-completion/human-publication.js');
const { holdRunForResultDecision } = await import('../../run-completion/result-decision.js');
const { representResultDecisions } = await import('../../run-engine/recovery.js');
const { beginRunArchive, endRunArchive } = await import('../../run-lifecycle/archive-fence.js');
const { updateSlotStatus } = await import('../../core/state.js');
const { DeterministicGateBlockedError, resolveWorkerTerminalContract } =
  await import('../../tasks/worker-terminal-contract.js');
type FinalizeStepContext = import('../../run-engine/finalize-step.js').FinalizeStepContext;
type Dependencies = import('./adopt-published-pr.js').PublicationAdoptionDependencies;

const reviewedHead = 'a'.repeat(40);
const prHead = 'b'.repeat(40);
const prBase = 'e'.repeat(40);
const approver = {
  principalId: 'human',
  credentialId: 'human-credential',
  displayName: 'Operator',
};
const noop = () => {};
function notImpl(): never {
  throw new Error('method not implemented in test fake');
}

const reviewedDiff = [
  'diff --git a/src/order.ts b/src/order.ts',
  'index 1111111..2222222 100644',
  '--- a/src/order.ts',
  '+++ b/src/order.ts',
  '@@ -1,3 +1,3 @@',
  ' const a = 1;',
  '-const sheet = old();',
  '+const sheet = configured();',
  ' export { a };',
  'diff --git a/CHANGELOG.md b/CHANGELOG.md',
  'index 3333333..4444444 100644',
  '--- a/CHANGELOG.md',
  '+++ b/CHANGELOG.md',
  '@@ -1,2 +1,3 @@',
  ' # Changelog',
  '+- Configure the order sheet before opening it.',
  ' ## 0.96.0',
  '',
].join('\n');

/** The same change after main was merged in: other line numbers and blob ids, same content. */
const republishedDiff = reviewedDiff
  .replace('index 1111111..2222222 100644', 'index 5555555..6666666 100644')
  .replace('@@ -1,3 +1,3 @@', '@@ -40,3 +40,3 @@')
  .replace('index 3333333..4444444 100644', 'index 7777777..8888888 100644')
  .replace('@@ -1,2 +1,3 @@', '@@ -1,4 +1,5 @@');

/** The CHANGELOG conflict resolved by hand: a different hunk in one file. */
const resolvedDiff = republishedDiff.replace(
  '+- Configure the order sheet before opening it.',
  '+- Configure the order sheet before opening it (#541).',
);

interface Fixture {
  run: Run;
  taskDir: string;
}

interface FixtureOptions {
  reviewed?: string;
  untracked?: ReviewDiffSnapshot['untrackedFiles'];
  tamper?: boolean;
  /** The gate's reviews, built from a review that certifies the package (default: just that one). */
  reviews?: (certifying: ReviewStatus) => ReviewStatus[];
  minimumReviews?: number;
  /** The gate points at another package than the ready decision's. */
  stalePackage?: boolean;
}

async function fixture(t: test.TestContext, options: FixtureOptions = {}): Promise<Fixture> {
  const taskDir = await mkdtemp(path.join(os.tmpdir(), 'adopt-content-'));
  t.after(() => rm(taskDir, { recursive: true, force: true }));
  const diff = options.reviewed ?? reviewedDiff;
  const diffPath = 'artifacts/publication-packages/diff-reviewed.diff';
  await mkdir(path.join(taskDir, 'artifacts', 'publication-packages'), { recursive: true });
  await writeFile(path.join(taskDir, diffPath), options.tamper ? `${diff}+tampered\n` : diff);
  await writeFile(path.join(taskDir, 'TASK.md'), '# task\n');
  const run = createRun({
    flowType: 'dev',
    project: 'generic-project',
    ticketOrPr: 'MANUAL-000183',
    branch: 'fix/manual-000183-fix-perps-configure-order-shee',
  });
  t.after(() => deleteTestRunIfPresent(run.id));
  const snapshot: ReviewDiffSnapshot = {
    source: 'local-git',
    baseRef: 'origin/main',
    baseSha: 'c'.repeat(40),
    headSha: reviewedHead,
    diffHash: reviewDiffHash(reviewSnapshotIdentityText(diff, options.untracked ?? [])),
    diffStat: { files: 2, additions: 2, deletions: 1 },
    ...(options.untracked ? { untrackedFiles: options.untracked } : {}),
    diffPath,
    capturedAt: '2026-11-08T22:37:56.755Z',
  };
  const prepared = makeReadyGatePackage({
    headSha: reviewedHead,
    branch: 'fix/manual-000183-fix-perps-configure-order-shee',
    reviewSnapshot: snapshot,
    reviewPolicy: { minimumReviews: options.minimumReviews ?? 1, requestedBy: 'dispatch' },
  });
  const certifying: ReviewStatus = {
    id: 'review-4',
    source: 'human-gate',
    mode: 'cold',
    loopNumber: 4,
    reviewerSessionId: 'session-4',
    reviewedHeadSha: reviewedHead,
    reviewedReviewSubjectHash: prepared.reviewSubjectHash,
    reviewSnapshot: snapshot,
    verdict: 'pass',
    unresolvedCount: 0,
  };
  return {
    taskDir,
    run: updateRun(run.id, {
      status: 'blocked',
      taskFile: path.join(taskDir, 'TASK.md'),
      engineState: {
        generation: 1,
        publishGate: {
          packageId: options.stalePackage ? 'pkg-newer' : prepared.id,
          packageHash: prepared.packageHash,
          publicationStatus: 'not_published',
          reviews: (options.reviews ?? ((review) => [review]))(certifying),
        },
      },
      decisions: [
        {
          id: 'publish-wait',
          type: 'engine_human_gate',
          title: 'Publish',
          description: '',
          createdAt: new Date().toISOString(),
          actions: [{ id: 'approve-publish', label: 'Publish', style: 'primary' }],
          payload: {
            kind: 'ready',
            prPackage: prepared,
            prNumber: null,
            repo: 'owner/repo',
            diffStat: { files: 2, additions: 2, deletions: 1 },
            workerReport: '',
            branch: 'fix/manual-000183-fix-perps-configure-order-shee',
          },
        },
      ],
    }),
  };
}

interface GithubOverrides {
  headRepo?: string;
  prBranch?: string;
  /** Records every compare path read, to prove the comparison is pinned. */
  compares?: string[];
  /** The PR's GitHub state (default: merged). */
  pr?: { state?: 'open' | 'closed'; merged_at?: string | null; draft?: boolean };
}

function dependencies(
  published: string,
  overrides: Partial<Dependencies> & GithubOverrides = {},
): Dependencies {
  const {
    headRepo = 'owner/repo',
    prBranch = 'fix/mobile-perps-configure-order-sheet',
    compares,
    pr,
    ...rest
  } = overrides;
  return {
    authorizeEvidenceAttestation: () => approver,
    authorizePublicationAdoption: () => approver,
    repository: async () => 'owner/repo',
    discover: async () => null,
    github: {
      prView: notImpl,
      prList: notImpl,
      prListFields: notImpl,
      prChecks: notImpl,
      prCreate: notImpl,
      prEdit: notImpl,
      prComment: notImpl,
      prReady: notImpl,
      repoView: notImpl,
      graphql: notImpl,
      rest: async <T>(_method: string, path: string, opts?: RestServiceOpts): Promise<T> => {
        if (path.endsWith('/commits')) return [{ sha: reviewedHead }, { sha: prHead }] as T;
        if (opts?.headers?.Accept?.includes('vnd.github.diff')) {
          if (!path.includes('/compare/'))
            throw new Error('the PR diff must be read for a pinned range');
          compares?.push(path);
          return published as T;
        }
        return {
          number: 541,
          html_url: 'https://github.com/owner/repo/pull/541',
          state: 'closed',
          merged_at: '2026-11-09T00:10:00Z',
          draft: false,
          ...pr,
          base: { sha: prBase, repo: { full_name: 'owner/repo' } },
          head: { sha: prHead, ref: prBranch, repo: { full_name: headRepo } },
        } as T;
      },
    } satisfies GitHubService,
    readiness: async (run) => ({
      state: 'ready',
      identity: { runId: run.id, generation: 1 },
      reasons: [],
    }),
    continuationRefusals: async () => [
      { code: 'run-work-progressing', prerequisite: 'lifecycle', message: 'Held for the test' },
    ],
    ...rest,
  };
}

const contentRequest = (run: Run): RunAdoptPublishedPrParams => ({
  runId: run.id,
  prRef: 'https://github.com/owner/repo/pull/541',
});

const attestedRequest = (run: Run): RunAdoptPublishedPrParams => ({
  runId: run.id,
  prRef: 'https://github.com/owner/repo/pull/541',
  headSha: reviewedHead,
  reason: 'Owner republished the reviewed commit; CHANGELOG conflict resolved by hand.',
  attestReviewedPublication: true,
});

test('a same-repository PR on another branch is adopted when its change matches the reviewed patch', async (t) => {
  const { run } = await fixture(t);
  const result = await runAdoptPublishedPr(
    contentRequest(run),
    noop,
    dependencies(republishedDiff),
  );
  assert.equal(result.receipt.match?.type, 'content-match');
  assert.equal(result.receipt.match?.runBranch, 'fix/manual-000183-fix-perps-configure-order-shee');
  assert.equal(result.receipt.match?.prBranch, 'fix/mobile-perps-configure-order-sheet');
  assert.deepEqual(result.receipt.match?.differingFiles, []);
  assert.deepEqual(result.receipt.match?.compared, { baseSha: prBase, headSha: prHead });
  assert.equal(result.receipt.headSha, prHead, 'content match adopts the observed PR head');
  assert.equal(result.receipt.observedBranch, 'fix/mobile-perps-configure-order-sheet');
  assert.match(result.receipt.reason, /content matches the reviewed patch/);
  const gate = getRun(run.id)!.decisions.find((decision) => decision.id === 'publish-wait')!;
  assert.deepEqual(gate.publicationAdoption, {
    receiptId: result.receipt.id,
    match: result.receipt.match,
    reason: result.receipt.reason,
  });
});

test('a content mismatch refuses, names the differing files and the attested command, and writes nothing', async (t) => {
  const { run } = await fixture(t);
  const before = structuredClone(getRun(run.id));
  await assert.rejects(
    runAdoptPublishedPr(contentRequest(run), noop, dependencies(resolvedDiff)),
    (error: Error) => {
      assert.match(error.message, /does not match the reviewed patch/);
      assert.match(error.message, /CHANGELOG\.md/);
      assert.doesNotMatch(error.message, /src\/order\.ts/);
      assert.match(error.message, /fix\/mobile-perps-configure-order-sheet/);
      assert.match(
        error.message,
        new RegExp(
          `farmslot run adopt-published-pr ${run.id} --pr https://github.com/owner/repo/pull/541 --head ${prHead} --attest-reviewed-publication --reason`,
        ),
      );
      return true;
    },
  );
  assert.deepEqual(getRun(run.id), before);
});

test('the attested head is the human override for a mismatch and records it as attested', async (t) => {
  const { run } = await fixture(t);
  const result = await runAdoptPublishedPr(attestedRequest(run), noop, dependencies(resolvedDiff));
  assert.equal(result.receipt.match?.type, 'attested');
  assert.deepEqual(result.receipt.match?.differingFiles, ['CHANGELOG.md']);
  assert.equal(result.receipt.match?.prBranch, 'fix/mobile-perps-configure-order-sheet');
  assert.equal(result.receipt.headSha, reviewedHead);
  assert.match(result.receipt.reason, /CHANGELOG conflict resolved by hand/);
  const gate = getRun(run.id)!.decisions.find((decision) => decision.id === 'publish-wait')!;
  assert.equal(gate.publicationAdoption?.match.type, 'attested');
});

test('an attested head whose content also matches is recorded as a content match', async (t) => {
  const { run } = await fixture(t);
  const result = await runAdoptPublishedPr(
    attestedRequest(run),
    noop,
    dependencies(republishedDiff),
  );
  assert.equal(result.receipt.match?.type, 'content-match');
  assert.equal(result.receipt.attested, true);
  assert.match(result.receipt.reason, /CHANGELOG conflict resolved by hand/);
});

test('never across repositories: a fork head refuses even with a matching patch or an attestation', async (t) => {
  const { run } = await fixture(t);
  const before = structuredClone(getRun(run.id));
  for (const request of [contentRequest(run), attestedRequest(run)])
    await assert.rejects(
      runAdoptPublishedPr(request, noop, dependencies(republishedDiff, { headRepo: 'fork/repo' })),
      /retained repository/,
    );
  assert.deepEqual(getRun(run.id), before);
});

test('a reviewed diff that no longer verifies, or untracked reviewed files, cannot prove a content match', async (t) => {
  const tampered = await fixture(t, { tamper: true });
  await assert.rejects(
    runAdoptPublishedPr(contentRequest(tampered.run), noop, dependencies(republishedDiff)),
    /reviewed patch could not be verified/,
  );
  const untracked = await fixture(t, {
    untracked: [{ path: 'notes/local.md', blobSha: 'd'.repeat(40), mode: '100644' as const }],
  });
  await assert.rejects(
    runAdoptPublishedPr(contentRequest(untracked.run), noop, dependencies(republishedDiff)),
    /notes\/local\.md/,
  );
});

test('a head without the attestation is refused; content mode adopts the observed head only', async (t) => {
  const { run } = await fixture(t);
  const invalid = { ...contentRequest(run), headSha: prHead };
  await assert.rejects(
    // @ts-expect-error A head belongs to the attested request only; the gateway refuses it at runtime too.
    runAdoptPublishedPr(invalid, noop, dependencies(republishedDiff)),
    /--head is only accepted with --attest-reviewed-publication/,
  );
});

test('the comparison reads the PR range pinned to the SHAs read with the facts', async (t) => {
  const { run } = await fixture(t);
  const compares: string[] = [];
  await runAdoptPublishedPr(contentRequest(run), noop, dependencies(republishedDiff, { compares }));
  assert.deepEqual(compares, [`repos/owner/repo/compare/${prBase}...${prHead}`]);
});

test("only a patch the gate's review policy certifies, on the gate package, can prove a content match", async (t) => {
  const refused = /the gate's review policy does not certify the recorded patch/;
  const cases: Array<[string, FixtureOptions, RegExp]> = [
    ['no review', { reviews: () => [] }, refused],
    [
      'a pass on another patch',
      {
        reviews: (review) => [
          { ...review, reviewSnapshot: { ...review.reviewSnapshot!, diffHash: 'f'.repeat(64) } },
        ],
      },
      refused,
    ],
    [
      'a second reviewer with open findings on the same patch',
      {
        reviews: (review) => [
          review,
          {
            ...review,
            id: 'review-5',
            reviewerSessionId: 'session-5',
            verdict: 'issues',
            unresolvedCount: 1,
          },
        ],
      },
      refused,
    ],
    [
      'a pass that still has unresolved findings',
      { reviews: (review) => [{ ...review, unresolvedCount: 2 }] },
      refused,
    ],
    [
      'a pass without a reviewer session',
      { reviews: (review) => [{ ...review, reviewerSessionId: null }] },
      refused,
    ],
    ['one pass where the policy needs two', { minimumReviews: 2 }, refused],
    ['a newer package on the gate', { stalePackage: true }, /not the gate's current package/],
  ];
  for (const [label, options, reason] of cases) {
    const { run } = await fixture(t, options);
    const before = structuredClone(getRun(run.id));
    await assert.rejects(
      runAdoptPublishedPr(contentRequest(run), noop, dependencies(republishedDiff)),
      reason,
      label,
    );
    assert.deepEqual(getRun(run.id), before, label);
  }
});

test('chained CI work follows the adopted PR branch and prepares it instead of reusing the slot checkout', async (t) => {
  const { run } = await fixture(t);
  updateRun(run.id, { slotId: 'slot-1' });
  const result = await runAdoptPublishedPr(
    contentRequest(run),
    noop,
    dependencies(republishedDiff),
  );
  const chain = buildCIWatchChainedRunParams(result.run, 'dispatch-pr-complete', 'owner/repo');
  assert.equal(chain?.createParams.branch, 'fix/mobile-perps-configure-order-sheet');
  assert.equal(chain?.createParams.ticketOrPr, 'owner/repo#541');
  assert.deepEqual(
    chain?.engineFlags,
    {},
    'the retained checkout is on the run branch, not the PR',
  );
  const sameBranch = buildCIWatchChainedRunParams(
    { ...result.run, branch: 'fix/mobile-perps-configure-order-sheet' },
    'dispatch-pr-complete',
    'owner/repo',
  );
  assert.deepEqual(sameBranch?.engineFlags, { skipPrepare: true, warmSessionReuse: true });
});

test('whitespace and file modes are part of the change', () => {
  const reindented = reviewedDiff.replace(
    '+const sheet = configured();',
    '+const sheet =  configured();',
  );
  assert.deepEqual(differingPatchFiles(reviewedDiff, reindented), ['src/order.ts']);
  const spaced = reviewedDiff.replace(
    '+- Configure the order sheet',
    '+-  Configure the order sheet',
  );
  assert.deepEqual(differingPatchFiles(reviewedDiff, spaced), ['CHANGELOG.md']);
  const executable = reviewedDiff.replace(
    'index 1111111..2222222 100644',
    'old mode 100644\nnew mode 100755\nindex 1111111..2222222',
  );
  assert.deepEqual(differingPatchFiles(reviewedDiff, executable), ['src/order.ts']);
});

test('per-file comparison ignores line offsets and blob ids, and reports renames, deletions and binaries', () => {
  assert.deepEqual(differingPatchFiles(reviewedDiff, republishedDiff), []);
  assert.deepEqual(differingPatchFiles(reviewedDiff, resolvedDiff), ['CHANGELOG.md']);
  const onlyOrder = reviewedDiff.slice(0, reviewedDiff.indexOf('diff --git a/CHANGELOG.md'));
  assert.deepEqual(differingPatchFiles(reviewedDiff, onlyOrder), ['CHANGELOG.md']);
  const binary = (blob: string) =>
    [
      'diff --git a/logo.png b/logo.png',
      `index 0000000..${blob}`,
      'Binary files a/logo.png and b/logo.png differ',
      '',
    ].join('\n');
  assert.deepEqual(differingPatchFiles(binary('1234567'), binary('1234567')), []);
  assert.deepEqual(differingPatchFiles(binary('1234567'), binary('7654321')), ['logo.png']);
  const rename = [
    'diff --git a/old.ts b/new.ts',
    'similarity index 100%',
    'rename from old.ts',
    'rename to new.ts',
    '',
  ].join('\n');
  assert.deepEqual(differingPatchFiles(rename, rename), []);
  assert.deepEqual(differingPatchFiles(rename, ''), ['old.ts -> new.ts']);
});

const OPEN = { state: 'open', merged_at: null } as const;

/** Post-publication readiness with a stale receipt, missing acceptance and a working worker. */
async function heldGate(run: Run) {
  let reads = 0;
  const readiness = await collectRunGateReadiness(
    run,
    null,
    {
      deterministic: async () => {
        reads += 1;
        throw new DeterministicGateBlockedError('stale', [
          {
            code: 'deterministic-stale',
            prerequisite: 'deterministic',
            message: 'Step 1 is stale.',
          },
        ]);
      },
      heldCheckout: async () => {
        reads += 1;
        return null;
      },
      acceptance: async () => ({ criteria: [], ledger: null, issues: ['Missing acceptance'] }),
      progress: async () => ({ kind: 'making-progress' }),
    },
    'post-publication',
  );
  return { codes: readiness.reasons.map((reason) => reason.code), reads };
}

const OTHER_GUARDS = ['acceptance-incomplete', 'run-work-progressing'];

function withReceipt(run: Run, receipt: HumanPublicationAdoptionReceipt): Run {
  return {
    ...run,
    engineState: {
      ...run.engineState,
      publishGate: { ...run.engineState?.publishGate, humanPublicationAdoption: receipt },
    },
  };
}

test('a person attesting a merged PR owes no deterministic receipts, matching content or not', async (t) => {
  for (const [published, match] of [
    [resolvedDiff, 'attested'],
    [republishedDiff, 'content-match'],
  ] as const) {
    const { run } = await fixture(t);
    const { receipt } = await runAdoptPublishedPr(
      attestedRequest(run),
      noop,
      dependencies(published),
    );
    assert.equal(receipt.observedState, 'merged');
    assert.equal(receipt.match?.type, match);
    assert.equal(receipt.attested, true);
    assert.deepEqual(await heldGate(getRun(run.id)!), { codes: OTHER_GUARDS, reads: 0 }, match);
  }
});

test('stored attested merged receipts without the attested field owe no deterministic receipts', async (t) => {
  const { run } = await fixture(t);
  const { receipt } = await runAdoptPublishedPr(
    attestedRequest(run),
    noop,
    dependencies(resolvedDiff),
  );
  const { attested: _attested, ...stored } = receipt;
  assert.deepEqual((await heldGate(withReceipt(run, stored))).codes, OTHER_GUARDS);
  const { match: _match, ...legacy } = stored;
  assert.deepEqual((await heldGate(withReceipt(run, legacy))).codes, OTHER_GUARDS);
});

test('an unattested content match and a service adoption of a merged PR still owe their receipts', async (t) => {
  const service = { ...approver, subjectKind: 'service' as const };
  for (const adopter of [approver, service]) {
    const { run } = await fixture(t);
    const { receipt } = await runAdoptPublishedPr(
      contentRequest(run),
      noop,
      dependencies(republishedDiff, { authorizePublicationAdoption: () => adopter }),
    );
    assert.equal(receipt.observedState, 'merged');
    assert.equal(receipt.match?.type, 'content-match');
    assert.equal('attested' in receipt, false);
    assert.equal(receipt.approver.subjectKind, adopter === service ? 'service' : undefined);
    const held = await heldGate(getRun(run.id)!);
    assert.deepEqual(held.codes, ['deterministic-stale', ...OTHER_GUARDS]);
    // Only a person's word settles them, whatever else the receipt records.
    const claimed = await heldGate(withReceipt(run, { ...receipt, attested: true }));
    assert.equal(claimed.codes.includes('deterministic-stale'), adopter === service);
  }
});

test('an attested open, draft or closed unmerged PR still owes its receipts', async (t) => {
  for (const pr of [
    OPEN,
    { ...OPEN, draft: true },
    { state: 'closed', merged_at: null } as const,
  ]) {
    const { run } = await fixture(t);
    const { receipt } = await runAdoptPublishedPr(
      attestedRequest(run),
      noop,
      dependencies(resolvedDiff, { pr }),
    );
    assert.equal(receipt.attested, true);
    assert.equal(receipt.observedState, pr.state);
    const held = await heldGate(getRun(run.id)!);
    assert.deepEqual(held.codes, ['deterministic-stale', ...OTHER_GUARDS]);
  }
});

function sh(cwd: string, command: string, ...args: string[]) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

let slots = 0;
/**
 * A settled run that owns a real slot: its checkout holds a recorded passing receipt that a later
 * source edit made stale, its retained task has no criteria and its worker's session was released.
 */
async function ownedSlotRun(t: test.TestContext, overrides: Partial<Run> = {}): Promise<Run> {
  const { run } = await fixture(t);
  const slotId = `adopt-slot-${process.pid}-${(slots += 1)}`;
  const repo = path.join(scratch, slotId);
  // The slot's task folder mirrors the gateway's one, which the run's task file names.
  const taskDir = path.join(repo, '.task', slotId);
  const ownTaskDir = path.join(scratch, 'projects', run.project, 'tasks', slotId);
  await mkdir(ownTaskDir, { recursive: true });
  await mkdir(path.join(taskDir, 'inputs'), { recursive: true });
  sh(repo, 'git', 'init', '-q', '-b', 'main');
  await writeFile(path.join(repo, 'app.js'), 'export const value = 1;\n');
  await writeFile(path.join(ownTaskDir, 'TASK.md'), '# task\n');
  await writeFile(
    path.join(taskDir, 'CHECKLIST.md'),
    '## Checklist\n- [ ] CI [DETERMINISTIC: ci.local_check]\n',
  );
  await writeFile(
    path.join(taskDir, 'inputs', 'worker-terminal-contract.json'),
    JSON.stringify({
      ...resolveWorkerTerminalContract(null, 'dev'),
      deterministicChecks: [
        {
          checklist: 'CHECKLIST.md',
          stepNumber: 1,
          reference: 'ci.local_check',
          command: 'echo passed',
        },
      ],
    }),
  );
  const mark = path.resolve(
    import.meta.dirname,
    '../../../../../packages/agent-runtime/scripts/mark-checklist-step.cjs',
  );
  sh(repo, process.execPath, mark, taskDir, '1');
  await writeFile(path.join(repo, 'app.js'), 'export const value = 2;\n');
  await writeFile(
    path.join(scratch, 'projects', run.project, 'project.json'),
    JSON.stringify({ name: run.project, default_branch: 'main' }),
  );
  await writeFile(
    path.join(privatePool, `${slotId}.json`),
    JSON.stringify({
      machine: slotId,
      project: run.project,
      platform: 'cli',
      host: 'localhost',
      ssh_user: os.userInfo().username,
      slots: [{ id: slotId, enabled: true, repo, session: slotId, resources: {} }],
    }),
  );
  await writeFile(
    path.join(scratch, 'status.json'),
    JSON.stringify({ slots: [{ slot: slotId, status: 'busy', current_run_id: run.id }] }),
  );
  updateRun(run.id, {
    status: 'reconciling',
    slotId,
    taskFile: path.join(ownTaskDir, 'TASK.md'),
    decisions: [],
    steps: FLOW_STEPS.dev.map((name) => ({ name, status: 'done' })),
    agentContexts: [
      {
        id: 'primary',
        role: 'primary',
        label: 'Worker',
        status: 'complete',
        runId: run.id,
        slotId,
        nativeSession: {
          sessionId: 'session',
          executionNodeId: slotId,
          ownerPrincipalId: 'owner',
          leaseId: 'lease',
          commandId: 'command',
          releasedAt: '2026-11-08T23:00:00Z',
        },
      },
    ],
    ...overrides,
  });
  await retainRunFixture(getRun(run.id)!);
  return getRun(run.id)!;
}

/** The production continuation checks, with only the slot release replaced. */
const live = (overrides: Parameters<typeof dependencies>[1] = {}) =>
  dependencies(resolvedDiff, {
    continuationRefusals: undefined,
    releaseSlot: async () => ({ released: true }),
    ...overrides,
  });

test('a stale receipt refuses an attested open PR and lets the merged one complete the run', async (t) => {
  const open = await ownedSlotRun(t);
  const refused = await runAdoptPublishedPr(attestedRequest(open), noop, live({ pr: OPEN }));
  assert.equal(refused.continuation, 'refused');
  assert.deepEqual(
    refused.refusals.map((reason) => reason.code),
    ['deterministic-stale'],
  );
  assert.equal(refused.run.status, 'reconciling');

  const merged = await ownedSlotRun(t);
  const result = await runAdoptPublishedPr(attestedRequest(merged), noop, live());
  assert.deepEqual(result.refusals, []);
  assert.equal(result.continuation, 'resumed');
  assert.equal(result.run.status, 'done');
});

test('an attested merged PR still answers to every other continuation guard', async (t) => {
  // Steps that are not settled leave the adopted run waiting, so its guards can be read.
  const owned = await ownedSlotRun(t, {
    steps: FLOW_STEPS.dev.map((name) => ({
      name,
      status: name === 'ci-watch' ? 'pending' : 'done',
    })),
  });
  const adopted = await runAdoptPublishedPr(attestedRequest(owned), noop, live());
  assert.equal(adopted.continuation, 'waiting');
  const run = getRun(owned.id)!;
  const codes = async (current: Run) =>
    (await adoptedPublicationContinuationRefusals(current)).map((reason) => reason.code);
  assert.deepEqual(await codes(run), []);

  const held = structuredClone(run.agentContexts!);
  delete held[0].nativeSession!.releasedAt;
  assert.deepEqual(await codes({ ...run, agentContexts: held }), ['run-progress-unconfirmed']);
  assert.deepEqual(await codes({ ...run, artifactBundle: undefined }), ['acceptance-unreadable']);
  const decision = {
    id: 'other',
    type: 'retrospective' as const,
    title: '',
    description: '',
    actions: [],
  };
  assert.deepEqual(
    await codes({ ...run, decisions: [{ ...decision, createdAt: run.createdAt }] }),
    ['publication-continuation-waiting'],
  );
  assert.deepEqual(
    await codes({ ...run, sourceProvenance: {} as NonNullable<Run['sourceProvenance']> }),
    ['publication-continuation-sources-unavailable'],
  );
  beginRunArchive(run.id);
  try {
    assert.deepEqual(await codes(run), ['publication-continuation-parked']);
  } finally {
    endRunArchive(run.id);
  }
  await updateSlotStatus(run.slotId!, { current_run_id: 'another-run' });
  assert.deepEqual(await codes(run), ['publication-continuation-not-owner']);
});

/** FINALIZE up to its first effect: it throws `finalization started` once its gate passes. */
const startFinalize = (
  runId: string,
  assertGatePrerequisites?: FinalizeStepContext['assertGatePrerequisites'],
) =>
  executeFinalizeStep(runId, {
    assertGatePrerequisites,
    broadcastFn: () => {
      throw new Error('finalization started');
    },
    latestResolvedHumanGateDecision,
    loadProjectVarsOrNull: async () => null,
    readPreparedPackage: async () => undefined,
    refreshRunLinks: async () => {},
    stepPartialIO: new Map(),
  });

test('finalize waives only the stale receipt of an interactive run whose merged PR was attested', async (t) => {
  const owned = await ownedSlotRun(t, {
    mode: 'interactive',
    engineState: { generation: 1 },
    steps: FLOW_STEPS.dev.map((name) => ({
      name,
      status: name === 'finalize' ? 'pending' : 'done',
    })),
  });
  // No publication approval applies to this run, so finalize reads the ordinary gate as well.
  assert.equal(requiresPublicationApproval(owned), false);
  const finalize = (assertGatePrerequisites?: FinalizeStepContext['assertGatePrerequisites']) =>
    startFinalize(owned.id, assertGatePrerequisites);
  await assert.rejects(finalize(), /ci\.local_check\) is stale/);
  await runAdoptPublishedPr(attestedRequest(owned), noop, live());
  await assert.rejects(finalize(), /finalization started/);
  // An unproven claim beside the stale receipt still refuses.
  await assert.rejects(
    finalize(async (run) => {
      const readiness = await collectRunGateReadiness(run, null);
      assert.deepEqual(
        readiness.reasons.map((reason) => reason.code),
        ['deterministic-stale'],
      );
      throw new RunGateNotReadyError(readiness, [
        ...readiness.reasons,
        {
          code: 'evidence-policy-unsatisfied',
          prerequisite: 'evidence',
          message: 'Unproven claim.',
        },
      ]);
    }),
    /Unproven claim/,
  );
});

test('a service retry never continues past stale receipts on a person attestation', async (t) => {
  const run = await ownedSlotRun(t);
  const refusing = live({
    compareContent: async () => ({ differingFiles: [] }),
    continuationRefusals: async () => [
      { code: 'run-work-progressing', prerequisite: 'lifecycle', message: 'Held for the test' },
    ],
  });
  // The person attests the current head, which also matches: a service may retry this receipt.
  const { receipt } = await runAdoptPublishedPr(
    { ...attestedRequest(run), headSha: prHead } as RunAdoptPublishedPrParams,
    noop,
    refusing,
  );
  assert.equal(receipt.attested, true);
  assert.equal(receipt.match?.type, 'content-match');
  const service = { ...approver, principalId: 'service', subjectKind: 'service' as const };
  const retried = await runAdoptPublishedPr(
    contentRequest(run),
    noop,
    live({ authorizePublicationAdoption: () => service }),
  );
  assert.equal(retried.continuation, 'refused');
  assert.deepEqual(
    retried.refusals.map((reason) => reason.code),
    ['deterministic-stale'],
  );
  assert.deepEqual(retried.receipt, receipt);
  const person = await runAdoptPublishedPr(contentRequest(run), noop, live());
  assert.equal(person.run.status, 'done');
});

test('a no-change run keeps its missing acceptance ledger excused after an attested merge', async (t) => {
  const { run } = await fixture(t);
  await runAdoptPublishedPr(attestedRequest(run), noop, dependencies(resolvedDiff));
  const adopted = getRun(run.id)!;
  let excused: boolean | undefined;
  await collectRunGateReadiness(
    { ...adopted, metrics: { ...adopted.metrics, disposition: 'already_fixed' } },
    null,
    {
      deterministic: async () => [
        {
          checklist: 'CHECKLIST.md',
          stepNumber: 1,
          reference: 'ci.local_check',
          command: 'echo passed',
          status: 'missing',
        } as DeterministicChecklistCheck,
      ],
      heldCheckout: async () => null,
      acceptance: async (_run, options) => {
        excused = options?.allowMissingLedger;
        return { criteria: [], ledger: null, issues: [] };
      },
      progress: async () => ({ kind: 'idle' }),
    },
    'post-publication',
  );
  assert.equal(excused, true);
});

const STALE_CHECK: RunGatePrerequisiteReason = {
  code: 'deterministic-stale',
  prerequisite: 'deterministic',
  message: 'Step 1 is stale.',
};

/**
 * Run 2a2127e0: the adoption was saved, the gateway restarted before the run continued, and the
 * resumed FINALIZE was refused, which left the run held on a result decision.
 */
async function refusedAfterRestart(
  t: test.TestContext,
  options: {
    pr?: GithubOverrides['pr'];
    reasons?: RunGatePrerequisiteReason[];
    heldFirst?: boolean;
    stoppedAt?: 'complete' | 'finalize';
  } = {},
) {
  const stoppedAt = options.stoppedAt ?? 'finalize';
  const unreached: readonly string[] = FLOW_STEPS.dev.slice(FLOW_STEPS.dev.indexOf(stoppedAt));
  const run = await ownedSlotRun(t, {
    ticketOrPr: 'TEST-567',
    status: 'human-gating',
    engineState: { generation: 1 },
    steps: FLOW_STEPS.dev.map((name) => ({
      name,
      status: unreached.includes(name) ? 'pending' : 'done',
    })),
    output: {
      capturedAt: new Date().toISOString(),
      workerFinished: true,
      artifactManifest: [],
      manifestDigest: 'digest',
      reportPath: 'artifacts/pr-description.md',
    },
  });
  const adopt = () =>
    runAdoptPublishedPr(
      attestedRequest(run),
      noop,
      live({
        ...(options.pr ? { pr: options.pr } : {}),
        // The restart: the receipt is durable and nothing continued the run.
        continuationRefusals: async () => [
          { code: 'run-progress-unconfirmed', prerequisite: 'lifecycle', message: 'Restarting' },
        ],
      }),
    );
  const refuse = async () => {
    updateRun(run.id, {
      status: 'completing',
      steps: getRun(run.id)!.steps.map((step) =>
        step.name === stoppedAt
          ? {
              ...step,
              status: 'failed',
              detail: 'Refused.',
              outputs: { gatePrerequisiteRefusal: { reasons: options.reasons ?? [STALE_CHECK] } },
            }
          : unreached.includes(step.name)
            ? { ...step, status: 'skipped' }
            : step,
      ),
    });
    assert.ok(await holdRunForResultDecision(run.id, stoppedAt, 'Refused.'));
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
  if (options.heldFirst) {
    await refuse();
    await tick();
    await adopt();
  } else {
    await adopt();
    await tick();
    await refuse();
  }
  await tick();
  // The output is captured again, then a second restart presents the hold again under another id.
  updateRun(run.id, { output: { ...getRun(run.id)!.output!, manifestDigest: 'recaptured' } });
  await representResultDecisions([getRun(run.id)!]);
  // The gateway's frozen copy of the dispatch contract, which a replay restores to the slot.
  const inputs = path.join(path.dirname(run.taskFile!), 'inputs');
  await mkdir(inputs, { recursive: true });
  await writeFile(
    path.join(inputs, 'worker-terminal-contract.json'),
    JSON.stringify({
      ...resolveWorkerTerminalContract(null, 'dev'),
      mode: run.mode ?? null,
      recordedEvidenceContractVersion: run.recordedEvidenceContractVersion ?? 0,
    }),
  );
  await writeFile(
    path.join(inputs, 'handoff.json'),
    JSON.stringify({ attemptId: run.id, project: run.project, flow: run.flowType }),
  );
  const held = getRun(run.id)!;
  assert.equal(held.status, 'needs-decision');
  return held;
}

const openDecisions = (run: Run) => run.decisions.filter((decision) => !decision.resolvedAt);

/** The retry left the hold and its refused step as they were. */
function assertStillHeld(before: Run, label: string) {
  const after = getRun(before.id)!;
  assert.equal(after.status, 'needs-decision', label);
  assert.deepEqual(
    openDecisions(after).map((decision) => decision.id),
    openDecisions(before).map((decision) => decision.id),
    label,
  );
  assert.equal(after.steps.find((step) => step.name === 'finalize')?.status, 'failed', label);
}

for (const stoppedAt of ['finalize', 'complete'] as const)
  test(`an attested retry continues past the ${stoppedAt} hold a restart left after the adoption`, async (t) => {
    const held = await refusedAfterRestart(t, { stoppedAt });
    const [first, second] = await Promise.all([
      runAdoptPublishedPr(attestedRequest(held), noop, live()),
      runAdoptPublishedPr(attestedRequest(held), noop, live()),
    ]);
    for (const result of [first, second]) {
      assert.deepEqual(result.refusals, []);
      assert.equal(result.continuation, 'resumed');
    }
    const run = getRun(held.id)!;
    assert.deepEqual(openDecisions(run), []);
    assert.equal(run.steps.find((step) => step.name === stoppedAt)?.status, 'pending');
    assert.equal(run.engineState?.generation, 2, 'two identical retries replay the step once');
    assert.equal(run.slotId, held.slotId);
    assert.deepEqual(
      run.engineState?.publishGate?.humanPublicationAdoption,
      held.engineState?.publishGate?.humanPublicationAdoption,
    );
    // The refused step passes its own gate now, stale receipt and all.
    if (stoppedAt === 'finalize')
      await assert.rejects(startFinalize(run.id), /finalization started/);
  });

type HoldOptions = Parameters<typeof refusedAfterRestart>[1];
const refusedWith = (prerequisite: RunGatePrerequisiteReason['prerequisite'], code: string) => ({
  reasons: [STALE_CHECK, { code, prerequisite, message: code } as RunGatePrerequisiteReason],
});
const foreignHolds: [string, HoldOptions, ((held: Run) => Partial<Run>)?][] = [
  ['of an open PR', { pr: OPEN }],
  ['of a draft PR', { pr: { ...OPEN, draft: true } }],
  ['of a closed unmerged PR', { pr: { state: 'closed', merged_at: null } }],
  ['from before the adoption', { heldFirst: true }],
  ['on evidence', refusedWith('evidence', 'evidence-policy-unsatisfied')],
  ['on acceptance', refusedWith('acceptance', 'acceptance-incomplete')],
  ['on review', refusedWith('review', 'review-fix-required')],
  ['with no recorded reason', { reasons: [] }],
  [
    'of a later generation',
    {},
    (held) => ({ engineState: { ...held.engineState, generation: 2 } }),
  ],
  [
    'of a no-change run',
    {},
    (held) => ({ metrics: { ...held.metrics, disposition: 'already_fixed' } }),
  ],
];
for (const [name, options, change] of foreignHolds)
  test(`an attested retry leaves a hold ${name} with a person`, async (t) => {
    const held = await refusedAfterRestart(t, options);
    if (change) updateRun(held.id, change(held));
    const overrides = options?.pr ? { pr: options.pr } : {};
    const result = await runAdoptPublishedPr(attestedRequest(held), noop, live(overrides));
    assert.equal(result.continuation, 'refused');
    assertStillHeld(held, name);
  });

test('a retry past a restart hold still answers to the live guards', async (t) => {
  const refusals = async (held: Run) => {
    const result = await runAdoptPublishedPr(attestedRequest(held), noop, live());
    assert.equal(result.continuation, 'refused');
    assertStillHeld(held, 'live guard');
    return result.refusals.map((reason) => reason.code);
  };
  const unowned = await refusedAfterRestart(t);
  await updateSlotStatus(unowned.slotId!, { current_run_id: 'another-run' });
  assert.deepEqual(await refusals(unowned), ['publication-continuation-not-owner']);

  const unreadable = await refusedAfterRestart(t);
  updateRun(unreadable.id, {
    artifactBundle: undefined,
    output: { ...unreadable.output!, artifactBundle: undefined },
  });
  assert.deepEqual(await refusals(unreadable), ['acceptance-unreadable']);

  const working = await refusedAfterRestart(t);
  const released = structuredClone(working.agentContexts!);
  const contexts = structuredClone(released);
  delete contexts[0].nativeSession!.releasedAt;
  updateRun(working.id, { agentContexts: contexts });
  assert.deepEqual(await refusals(working), ['run-progress-unconfirmed']);
  updateRun(working.id, { agentContexts: released }); // Cleanup deletes only a released worker's run.

  const waiting = await refusedAfterRestart(t);
  const other = updateRun(waiting.id, {
    decisions: [
      {
        id: 'other',
        type: 'retrospective',
        title: '',
        description: '',
        actions: [],
        createdAt: waiting.createdAt,
      },
      ...waiting.decisions,
    ],
  });
  assert.deepEqual(await refusals(other), ['publication-continuation-waiting']);
});

test('a service retry never supersedes a restart hold on a person attestation', async (t) => {
  const held = await refusedAfterRestart(t);
  const adoption = held.engineState!.publishGate!.humanPublicationAdoption!;
  const service = { ...approver, principalId: 'service', subjectKind: 'service' as const };
  assert.ok(continuationHold(held, adoption, approver));
  assert.equal(continuationHold(held, adoption, service), undefined);
  await assert.rejects(
    runAdoptPublishedPr(
      contentRequest(held),
      noop,
      live({ authorizePublicationAdoption: () => service }),
    ),
    /only a person may continue it/,
  );
  assertStillHeld(held, 'service');
});
