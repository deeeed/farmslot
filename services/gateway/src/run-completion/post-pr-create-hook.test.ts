import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { Run } from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import type { ProjectVars } from '../core/config.js';
import { fakeGitHubService } from '../integrations/github-test-fixtures.js';
import { makeReadyGatePackage } from '../run-engine/test-fixtures.js';
import { makeVars } from '../runners/test-fixtures.js';

import { makeRun } from './test-fixtures.js';

const approvedHead = 'a'.repeat(40);
const hookHead = 'c'.repeat(40);
const unrelatedHead = 'd'.repeat(40);
let branch = 'feat/changelog-link';
const vars = makeVars({ remoteRepo: '/fixture/repo', repo: '/fixture/repo' });

let run: Run;
let existingPrNumber: number | null;
let postPrCreateHook: string | undefined;
let hookExitCode: number;
let hookThrows: boolean;
let slotVarsThrows: boolean;
let hookResultHead: string;
let hookIsDescendant: boolean;
let hookChangedFiles: string[];
let hookDiffExitCode: number;
let hookAdvancesRemote: boolean;
let signatureError: string | null;
let remoteHead: string;
let probeHead: string;
const commands: string[] = [];
const substeps: Array<{ name?: string; detail?: string }> = [];
const mutations: string[] = [];
const signatureChecks: Array<{ baseRef: string; headRef: string }> = [];
const persistedStates: Array<unknown> = [];

const ok = (stdout = '') => ({ stdout, stderr: '', exitCode: 0 });

function makeProjectVars(): ProjectVars {
  return {
    projectName: 'fixture-project',
    projectConfig: '/fixture/projects/fixture-project/project.json',
    projectFixturesDir: '/fixture/projects/fixture-project/fixtures',
    projectTemplatesDir: '/fixture/projects/fixture-project/templates',
    projectJson: {
      name: 'fixture-project',
      default_branch: 'main',
      ci: { repo: 'MetaMask/core', enabled: false },
      ...(postPrCreateHook ? { hooks: { post_pr_create: postPrCreateHook } } : {}),
    },
    runtimeDir: '.agent',
    artifactDir: '.task',
    recipeDir: '.agent/recipes',
  };
}

const config = await import('../core/config.js');
mock.module('../core/config.js', {
  namedExports: {
    ...config,
    loadSlotVars: async () => {
      if (slotVarsThrows) throw new Error('slot vars unavailable');
      return vars;
    },
    loadProjectVars: async () => makeProjectVars(),
  },
});

const execution = await import('../core/exec.js');
mock.module('../core/exec.js', {
  namedExports: {
    ...execution,
    execOnSlot: async (_vars: unknown, command: string) => {
      commands.push(command);
      if (command.includes('CONFLICT_EXIT:')) {
        return ok(
          `HEAD:${probeHead}\nFETCH_OK:1\nREF_OK:1\nBEHIND:0\nAHEAD:1\nCONFLICT_EXIT:0\nTREE_BEGIN\nTREE_END\n`,
        );
      }
      if (command.includes('link-changelog-pr.mjs')) {
        if (hookThrows) throw new Error('transport disconnected');
        if (hookExitCode !== 0) {
          return { stdout: '', stderr: 'push rejected', exitCode: hookExitCode };
        }
        if (hookAdvancesRemote && hookResultHead !== approvedHead) {
          remoteHead = hookResultHead;
          probeHead = hookResultHead;
        }
        return ok('updated changelog');
      }
      if (command.includes('FILES_BEGIN')) {
        const header = [`LOCAL=${hookResultHead}`, `REMOTE=${remoteHead}`];
        if (hookIsDescendant && hookResultHead !== approvedHead) header.push('ANCESTOR=1');
        const payload = hookChangedFiles.length > 0 ? `${hookChangedFiles.join('\0')}\0` : '';
        return ok(
          `${header.join('\n')}\nFILES_BEGIN\n${payload}\nFILES_END\nDIFF_EXIT=${hookDiffExitCode}\n`,
        );
      }
      if (command.includes('rev-parse HEAD')) return ok(probeHead);
      if (command.includes('push -u origin')) {
        remoteHead = probeHead;
        return ok();
      }
      if (command.includes('ls-remote')) return ok(`${remoteHead}\trefs/heads/${branch}\n`);
      if (command.includes('config --local')) return ok();
      throw new Error(`Unexpected fixture command: ${command}`);
    },
  },
});

const store = await import('../runs/store.js');
mock.module('../runs/store.js', {
  namedExports: {
    ...store,
    getRun: () => run,
    updateRun: (_id: string, patch: Partial<Run>) => (run = { ...run, ...patch }),
    persistRunNow: async (targetRun: Run, reason?: string) => {
      if (reason === 'post-pr-create-hook') {
        persistedStates.push(structuredClone(targetRun.engineState?.publishGate?.postPrCreateHook));
        mutations.push(
          `persistHook:${targetRun.engineState?.publishGate?.postPrCreateHook?.status}`,
        );
      }
    },
    updateRunStep: () => {},
  },
});

const linkage = await import('../integrations/pr-linkage.js');
mock.module('../integrations/pr-linkage.js', {
  namedExports: {
    ...linkage,
    findPRNumber: async () => existingPrNumber,
    persistRunPrNumber: async (_id: string, prNumber: number) => {
      mutations.push(`persist:${prNumber}`);
    },
    recordRunPRPublication: async () => {
      mutations.push('record');
    },
  },
});

const signatures = await import('./commit-signatures.js');
mock.module('./commit-signatures.js', {
  namedExports: {
    ...signatures,
    assertCommitSignatures: async (_vars: unknown, baseRef: string, headRef = 'HEAD') => {
      signatureChecks.push({ baseRef, headRef });
      if (signatureError && headRef === hookHead) throw new Error(signatureError);
    },
  },
});

const template = await import('./pr-template.js');
mock.module('./pr-template.js', {
  namedExports: { ...template, readGitHubPrTemplate: async () => null },
});

const githubModule = await import('../integrations/github-client.js');
mock.module('../integrations/github-client.js', {
  namedExports: {
    ...githubModule,
    github: fakeGitHubService(githubModule.github, {
      prCreate: async () => {
        mutations.push('prCreate');
        return 'https://github.com/MetaMask/core/pull/4321';
      },
      prEdit: async () => {
        mutations.push('prEdit');
        return '';
      },
      prReady: async () => {
        mutations.push('prReady');
      },
      prView: async () => ({ state: 'OPEN', isDraft: true, mergedAt: null }),
      prComment: async () => '',
      rest: async () => [],
      graphql: async () => ({}),
    }),
  },
});

const prPublicationModule = './pr-publication.js?post-pr-create-fixture';
mock.module('./pr-publication.js', { namedExports: await import(prPublicationModule) });
const publicationArtifactsModule = './publication-artifacts.js?post-pr-create-fixture';
mock.module('./publication-artifacts.js', {
  namedExports: await import(publicationArtifactsModule),
});
const pushModule = './publication-push.js?post-pr-create-fixture';
mock.module('./publication-push.js', { namedExports: await import(pushModule) });
const postPrHookModule = '../host-services/post-pr-create-hook.js?post-pr-create-fixture';
const postPrHookExports = (await import(
  postPrHookModule
)) as typeof import('../host-services/post-pr-create-hook.js');
mock.module('../host-services/post-pr-create-hook.js', { namedExports: postPrHookExports });
const completionModule = './orchestrator.js?post-pr-create-fixture';
const { publishCompletionPackage } = (await import(
  completionModule
)) as typeof import('./orchestrator.js');

function makeApprovedPackage() {
  return makeReadyGatePackage({
    branch,
    headSha: approvedHead,
    draftTitle: 'feat(perps): link changelog PR automatically',
    draftBody: '## Summary\nAutomated PR publication.',
    evidenceManifest: [],
    selectedEvidenceKeys: [],
    publicationTarget: 'ready',
  });
}

beforeEach(() => {
  branch = 'feat/changelog-link';
  run = makeRun({
    flowType: 'dev',
    slotId: 'core-1',
    branch,
    prNumber: undefined,
    taskFile: undefined,
  });
  existingPrNumber = null;
  postPrCreateHook =
    'node "{{farmslot_dir}}/projects/metamask-core-farm/setup/link-changelog-pr.mjs"';
  hookExitCode = 0;
  hookThrows = false;
  slotVarsThrows = false;
  hookResultHead = hookHead;
  hookIsDescendant = true;
  hookChangedFiles = ['packages/perps-controller/CHANGELOG.md'];
  hookDiffExitCode = 0;
  hookAdvancesRemote = true;
  signatureError = null;
  remoteHead = approvedHead;
  probeHead = approvedHead;
  commands.length = 0;
  substeps.length = 0;
  mutations.length = 0;
  signatureChecks.length = 0;
  persistedStates.length = 0;
});

test('post_pr_create persists pending intent before prCreate, passes shell-quoted env vars, verifies --no-renames -z diff, and completes', async () => {
  branch = "feat/$(id)-'quoted';echo";
  run = makeRun({
    flowType: 'dev',
    slotId: 'core-1',
    branch,
    prNumber: undefined,
    taskFile: undefined,
  });

  const result = await publishCompletionPackage(run.id, makeApprovedPackage(), {
    publicationTarget: 'ready',
    emit: (_event, payload) => substeps.push(payload),
  });

  assert.equal(result.prNumber, 4321);
  assert.equal(result.publishedHeadSha, hookHead);
  assert.equal(result.publicationStatus, 'published_ready');
  assert.ok(substeps.some((step) => step.name === 'post-pr-create-hook'));

  // Durable pending state must be flushed BEFORE prCreate.
  assert.ok(mutations.indexOf('persistHook:pending') >= 0);
  assert.ok(mutations.indexOf('persistHook:pending') < mutations.indexOf('prCreate'));

  const hookCommand = commands.find((command) => command.includes('link-changelog-pr.mjs'));
  assert.ok(hookCommand, 'expected post_pr_create hook to execute');
  assert.ok(hookCommand.includes("FARMSLOT_PR_NUMBER='4321'"));
  assert.ok(hookCommand.includes("FARMSLOT_BRANCH='feat/$(id)-'\\''quoted'\\'';echo'"));
  assert.ok(hookCommand.includes("FARMSLOT_BASE_BRANCH='main'"));
  assert.ok(hookCommand.includes("FARMSLOT_CI_REPO='MetaMask/core'"));
  assert.ok(hookCommand.includes("FARMSLOT_REPO='/fixture/repo'"));
  assert.ok(hookCommand.includes("cd '/fixture/repo'"));

  const probeCommand = commands.find((command) => command.includes('FILES_BEGIN'));
  assert.ok(probeCommand?.includes('refs/heads/'));
  assert.ok(probeCommand?.includes('diff --no-renames --name-only -z'));
  assert.ok(signatureChecks.some((c) => c.baseRef === approvedHead && c.headRef === hookHead));
  assert.equal(run.engineState?.publishGate?.postPrCreateHook?.status, 'completed');
  assert.equal(run.engineState?.publishGate?.postPrCreateHook?.prNumber, 4321);
  assert.equal(run.engineState?.publishGate?.postPrCreateHook?.adoptedHeadSha, hookHead);
  assert.ok(run.engineState?.publishGate?.postPrCreateHook?.completedAt);
});

test('post_pr_create refuses adoption and fails closed BEFORE markPRReady when hook pushes non-changelog files', async () => {
  hookChangedFiles = [
    'packages/perps-controller/CHANGELOG.md',
    'packages/perps-controller/src/index.ts',
  ];
  hookAdvancesRemote = true;
  const warnings: string[] = [];
  mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args.join(' ')));

  await assert.rejects(
    publishCompletionPackage(run.id, makeApprovedPackage(), {
      publicationTarget: 'ready',
    }),
    /Publication remote HEAD mismatch/,
  );

  assert.equal(
    mutations.includes('prReady'),
    false,
    'must never promote draft to ready on rejected push',
  );
  assert.ok(
    warnings.some((line) =>
      line.includes('non-changelog file(s): "packages/perps-controller/src/index.ts"'),
    ),
  );
  assert.equal(run.engineState?.publishGate?.postPrCreateHook?.adoptedHeadSha, undefined);
});

test('post_pr_create refuses trailing-whitespace path tricks and non-zero git diff exit', async () => {
  hookChangedFiles = ['packages/perps-controller/CHANGELOG.md '];
  hookAdvancesRemote = true;
  const warnings: string[] = [];
  mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args.join(' ')));

  const whitespaceOutcome = await postPrHookExports.verifyAdoptedPostPrCreateHead(
    vars,
    branch,
    approvedHead,
    { verifySignatures: async () => {} },
  );
  // First simulate hook advancing remote.
  remoteHead = hookHead;
  const wsChecked = await postPrHookExports.verifyAdoptedPostPrCreateHead(
    vars,
    branch,
    approvedHead,
    { verifySignatures: async () => {} },
  );
  assert.equal(whitespaceOutcome.adopted, false);
  assert.equal(wsChecked.adopted, false);
  assert.match(wsChecked.reason ?? '', /non-changelog file\(s\)/);

  hookChangedFiles = ['packages/perps-controller/CHANGELOG.md'];
  hookDiffExitCode = 128;
  const diffFail = await postPrHookExports.verifyAdoptedPostPrCreateHead(
    vars,
    branch,
    approvedHead,
    { verifySignatures: async () => {} },
  );
  assert.equal(diffFail.adopted, false);
  assert.match(diffFail.reason ?? '', /git diff failed.*128/);
});

test('post_pr_create refuses adoption and fails closed BEFORE markPRReady when hook pushes an unsigned commit', async () => {
  signatureError = 'Unsigned outgoing commit(s): cccccccccccc';
  hookAdvancesRemote = true;
  const warnings: string[] = [];
  mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args.join(' ')));

  await assert.rejects(
    publishCompletionPackage(run.id, makeApprovedPackage(), {
      publicationTarget: 'ready',
    }),
    /Publication remote HEAD mismatch/,
  );

  assert.equal(
    mutations.includes('prReady'),
    false,
    'must never promote draft to ready on unsigned push',
  );
  assert.ok(warnings.some((line) => line.includes('signature verification failed')));
  assert.equal(run.engineState?.publishGate?.postPrCreateHook?.adoptedHeadSha, undefined);
});

test('post_pr_create refuses adoption when origin ref does not match local branch ref', async () => {
  hookAdvancesRemote = false;
  const warnings: string[] = [];
  mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args.join(' ')));

  const result = await publishCompletionPackage(run.id, makeApprovedPackage(), {
    publicationTarget: 'draft',
  });

  assert.equal(result.publishedHeadSha, approvedHead);
  assert.ok(warnings.some((line) => line.includes('does not match local')));
});

test('runPostPrCreateHook catches loadSlotVars errors non-fatally', async () => {
  slotVarsThrows = true;
  const warnings: string[] = [];
  mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args.join(' ')));

  const outcome = await postPrHookExports.runPostPrCreateHook(run, makeProjectVars(), {
    prNumber: 4321,
    ciRepo: 'MetaMask/core',
    branch,
    baseBranch: 'main',
    headSha: approvedHead,
    verifySignatures: async () => {},
  });

  assert.equal(outcome.headSha, approvedHead);
  assert.equal(outcome.adopted, false);
  assert.equal(outcome.completed, false);
  assert.ok(warnings.some((line) => line.includes('slot vars unavailable')));
});

test('post_pr_create expansion error is caught non-fatally and does not orphan the new PR', async () => {
  postPrCreateHook = 'echo {{metro_port}}';
  const warnings: string[] = [];
  mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args.join(' ')));

  const result = await publishCompletionPackage(run.id, makeApprovedPackage(), {
    publicationTarget: 'ready',
  });

  assert.equal(result.prNumber, 4321);
  assert.equal(result.publishedHeadSha, approvedHead);
  assert.equal(result.publicationStatus, 'published_ready');
  assert.ok(warnings.some((line) => line.includes('post_pr_create hook failed for PR #4321')));
  assert.equal(run.engineState?.publishGate?.postPrCreateHook?.status, 'pending');
  assert.equal(run.engineState?.publishGate?.postPrCreateHook?.completedAt, undefined);
  assert.ok(mutations.includes('prReady'));
  assert.ok(mutations.includes('record'));
});

test('post_pr_create failure warns and leaves hook state pending for replay without orphaning PR', async () => {
  hookExitCode = 1;
  hookResultHead = approvedHead;
  const warnings: string[] = [];
  mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args.join(' ')));

  const result = await publishCompletionPackage(run.id, makeApprovedPackage(), {
    publicationTarget: 'ready',
  });

  assert.equal(result.prNumber, 4321);
  assert.equal(result.publishedHeadSha, approvedHead);
  assert.equal(result.publicationStatus, 'published_ready');
  assert.ok(warnings.some((line) => line.includes('post_pr_create hook exited 1')));
  assert.equal(run.engineState?.publishGate?.postPrCreateHook?.status, 'pending');
  assert.equal(run.engineState?.publishGate?.postPrCreateHook?.prNumber, 4321);
  assert.equal(run.engineState?.publishGate?.postPrCreateHook?.completedAt, undefined);
  assert.ok(mutations.includes('prReady'));
});

test('finalize replay resumes pending post_pr_create even after crash right after prCreate before prNumber was recorded', async () => {
  existingPrNumber = 4321;
  hookResultHead = approvedHead;
  run = makeRun({
    flowType: 'dev',
    slotId: 'core-1',
    branch,
    prNumber: undefined,
    taskFile: undefined,
    engineState: {
      publishGate: {
        publicationStatus: 'pending_publish',
        postPrCreateHook: {
          status: 'pending',
          approvedHeadSha: approvedHead,
        },
      },
    },
  });

  // When hook runs, simulate it advancing branch/remote to hookHead.
  let hookRan = false;
  const prevExec = commands;
  void prevExec;
  hookResultHead = approvedHead;
  const firstResult = await publishCompletionPackage(run.id, makeApprovedPackage(), {
    publicationTarget: 'ready',
  });
  hookRan = commands.some((command) => command.includes('link-changelog-pr.mjs'));
  assert.equal(hookRan, true);
  assert.equal(firstResult.prNumber, 4321);
  assert.equal(run.engineState?.publishGate?.postPrCreateHook?.status, 'completed');
  assert.equal(run.engineState?.publishGate?.postPrCreateHook?.prNumber, 4321);
});

test('finalize replay reconciles a changelog-only commit already pushed while postPrCreateHook was still pending', async () => {
  existingPrNumber = 4321;
  probeHead = hookHead;
  remoteHead = hookHead;
  hookResultHead = hookHead;
  run = makeRun({
    flowType: 'dev',
    slotId: 'core-1',
    branch,
    prNumber: 4321,
    taskFile: undefined,
    engineState: {
      publishGate: {
        publicationStatus: 'publish_failed',
        postPrCreateHook: {
          status: 'pending',
          prNumber: 4321,
          approvedHeadSha: approvedHead,
        },
      },
    },
  });

  const result = await publishCompletionPackage(run.id, makeApprovedPackage(), {
    publicationTarget: 'ready',
  });

  assert.equal(result.prNumber, 4321);
  assert.equal(result.publishedHeadSha, hookHead);
  assert.equal(result.publicationStatus, 'published_ready');
  assert.equal(
    commands.some((command) => command.includes('link-changelog-pr.mjs')),
    false,
    'already-pushed verified commit should reconcile without re-running hook',
  );
  assert.equal(run.engineState?.publishGate?.postPrCreateHook?.status, 'completed');
  assert.equal(run.engineState?.publishGate?.postPrCreateHook?.adoptedHeadSha, hookHead);
});

test('already-published replay returns recorded adoptedHeadSha instead of falling back to approvedHead', async () => {
  run = makeRun({
    flowType: 'dev',
    slotId: 'core-1',
    branch,
    prNumber: 4321,
    taskFile: undefined,
    engineState: {
      publishGate: {
        publicationStatus: 'published_ready',
        prNumber: 4321,
        postPrCreateHook: {
          status: 'completed',
          prNumber: 4321,
          approvedHeadSha: approvedHead,
          completedAt: '2026-12-01T00:00:00.000Z',
          adoptedHeadSha: hookHead,
        },
      },
    },
  });

  const result = await publishCompletionPackage(run.id, makeApprovedPackage(), {
    publicationTarget: 'ready',
  });

  assert.equal(result.prNumber, 4321);
  assert.equal(result.publishedHeadSha, hookHead);
  assert.equal(commands.length, 0);
});

test('finalize replay reuses verified adoptedHeadSha without re-running completed post_pr_create', async () => {
  existingPrNumber = 4321;
  probeHead = hookHead;
  remoteHead = hookHead;
  run = makeRun({
    flowType: 'dev',
    slotId: 'core-1',
    branch,
    prNumber: 4321,
    taskFile: undefined,
    engineState: {
      publishGate: {
        publicationStatus: 'publish_failed',
        postPrCreateHook: {
          status: 'completed',
          prNumber: 4321,
          approvedHeadSha: approvedHead,
          completedAt: '2026-12-01T00:00:00.000Z',
          adoptedHeadSha: hookHead,
        },
      },
    },
  });

  const result = await publishCompletionPackage(run.id, makeApprovedPackage(), {
    publicationTarget: 'ready',
  });

  assert.equal(result.prNumber, 4321);
  assert.equal(result.publishedHeadSha, hookHead);
  assert.equal(result.publicationStatus, 'published_ready');
  assert.equal(
    commands.some((command) => command.includes('link-changelog-pr.mjs')),
    false,
  );
});

test('post_pr_create transport error warns and completes publication cleanly', async () => {
  hookThrows = true;
  const warnings: string[] = [];
  mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args.join(' ')));

  const result = await publishCompletionPackage(run.id, makeApprovedPackage(), {
    publicationTarget: 'draft',
  });

  assert.equal(result.prNumber, 4321);
  assert.equal(result.publishedHeadSha, approvedHead);
  assert.equal(result.publicationStatus, 'published_draft');
  assert.ok(warnings.some((line) => line.includes('transport disconnected')));
});

test('post_pr_create keeps approved HEAD when hook moves to a non-descendant commit', async () => {
  hookResultHead = unrelatedHead;
  hookIsDescendant = false;
  hookAdvancesRemote = false;
  const warnings: string[] = [];
  mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args.join(' ')));

  const result = await publishCompletionPackage(run.id, makeApprovedPackage(), {
    publicationTarget: 'draft',
  });

  assert.equal(result.publishedHeadSha, approvedHead);
  assert.ok(warnings.some((line) => line.includes('not a descendant')));
});

test('post_pr_create does not run when updating an already-existing PR', async () => {
  existingPrNumber = 9876;

  const result = await publishCompletionPackage(run.id, makeApprovedPackage(), {
    publicationTarget: 'draft',
  });

  assert.equal(result.prNumber, 9876);
  assert.equal(result.publishedHeadSha, approvedHead);
  assert.equal(
    commands.some((command) => command.includes('link-changelog-pr.mjs')),
    false,
  );
});

test('no extra slot execution occurs when hooks.post_pr_create is unset', async () => {
  postPrCreateHook = undefined;

  const result = await publishCompletionPackage(run.id, makeApprovedPackage(), {
    publicationTarget: 'draft',
  });

  assert.equal(result.prNumber, 4321);
  assert.equal(result.publishedHeadSha, approvedHead);
  assert.equal(
    commands.some((command) => command.includes('FILES_BEGIN')),
    false,
  );
});
