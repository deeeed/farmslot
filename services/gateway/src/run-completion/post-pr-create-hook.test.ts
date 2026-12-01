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
const branch = 'feat/changelog-link';
const vars = makeVars({ remoteRepo: '/fixture/repo', repo: '/fixture/repo' });

let run: Run;
let existingPrNumber: number | null;
let postPrCreateHook: string | undefined;
let hookExitCode: number;
let hookThrows: boolean;
let hookResultHead: string;
let hookIsDescendant: boolean;
let remoteHead: string;
const commands: string[] = [];
const substeps: Array<{ name?: string; detail?: string }> = [];
const mutations: string[] = [];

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
    loadSlotVars: async () => vars,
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
          `HEAD:${approvedHead}\nFETCH_OK:1\nREF_OK:1\nBEHIND:0\nAHEAD:1\nCONFLICT_EXIT:0\nTREE_BEGIN\nTREE_END\n`,
        );
      }
      if (command.includes('link-changelog-pr.mjs')) {
        if (hookThrows) throw new Error('transport disconnected');
        if (hookExitCode !== 0) {
          return { stdout: '', stderr: 'push rejected', exitCode: hookExitCode };
        }
        if (hookIsDescendant && hookResultHead !== approvedHead) {
          remoteHead = hookResultHead;
        }
        return ok('updated changelog');
      }
      if (command.includes('ANCESTOR=1')) {
        const lines = [`HEAD=${hookResultHead}`];
        if (hookIsDescendant && hookResultHead !== approvedHead) lines.push('ANCESTOR=1');
        return ok(`${lines.join('\n')}\n`);
      }
      if (command.includes('rev-parse HEAD')) return ok(approvedHead);
      if (command.includes('push -u origin')) {
        remoteHead = approvedHead;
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
  namedExports: { ...signatures, assertCommitSignatures: async () => {} },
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
mock.module('../host-services/post-pr-create-hook.js', {
  namedExports: await import(postPrHookModule),
});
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
  run = makeRun({
    flowType: 'dev',
    slotId: 'core-1',
    branch,
    prNumber: undefined,
    taskFile: undefined,
  });
  existingPrNumber = null;
  postPrCreateHook =
    'node "{{farmslot_dir}}/projects/metamask-core-farm/setup/link-changelog-pr.mjs" --pr "{{PR_NUMBER}}" --branch "{{BRANCH}}" --base "{{BASE_BRANCH}}" --repo "{{CI_REPO}}"';
  hookExitCode = 0;
  hookThrows = false;
  hookResultHead = hookHead;
  hookIsDescendant = true;
  remoteHead = approvedHead;
  commands.length = 0;
  substeps.length = 0;
  mutations.length = 0;
});

test('post_pr_create expands placeholders, adopts descendant HEAD, and verifies origin against new HEAD', async () => {
  const result = await publishCompletionPackage(run.id, makeApprovedPackage(), {
    publicationTarget: 'ready',
    emit: (_event, payload) => substeps.push(payload),
  });

  assert.equal(result.prNumber, 4321);
  assert.equal(result.publishedHeadSha, hookHead);
  assert.equal(result.publicationStatus, 'published_ready');
  assert.ok(substeps.some((step) => step.name === 'post-pr-create-hook'));

  const hookCommand = commands.find((command) => command.includes('link-changelog-pr.mjs'));
  assert.ok(hookCommand, 'expected post_pr_create hook to execute');
  assert.match(hookCommand, /--pr "4321"/);
  assert.match(hookCommand, /--branch "feat\/changelog-link"/);
  assert.match(hookCommand, /--base "main"/);
  assert.match(hookCommand, /--repo "MetaMask\/core"/);
  assert.ok(hookCommand.includes("cd '/fixture/repo'"));
  assert.deepEqual(mutations.slice(0, 2), ['prCreate', 'persist:4321']);
  assert.ok(mutations.includes('record'));
});

test('post_pr_create failure warns and completes publication without orphaning the new PR', async () => {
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
  assert.ok(mutations.includes('prReady'));
  assert.ok(mutations.includes('record'));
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
    commands.some((command) => command.includes('ANCESTOR=1')),
    false,
  );
});
