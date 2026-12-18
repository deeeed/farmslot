import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildHandoffMetadata, builtinTerminalContract } from '@farmslot/agent-runtime';
import {
  type ProjectConfig,
  RECIPE_ACTION_MANIFEST_SCHEMA_URL,
  type RecipeActionManifestDocument,
  type RecipeClaimLedger,
} from '@farmslot/protocol';
import {
  assertEvidencePath,
  createRecipeRunner,
  createStandardCoreAdapters,
  loadBoundTaskClaims,
  syncTaskAcceptanceLedger,
  TaskAcceptanceRefusal,
} from '@farmslot/recipe-runner';
import { runRecipeRunnerCli } from '@farmslot/recipe-runner/cli';

import { handleRun } from '../src/harness/commands/run.js';
import { withProjectRecipeHost } from '../src/harness/project-host.js';

const EXPECTED_HELPER_RULE =
  "A command node's helper path must be a static path relative to the target; tokens ending in .ts/.js/.sh (plus .mjs/.cjs/.jsx/.tsx/.py) are preflighted as files.";

const require = createRequire(import.meta.url);
const acceptanceCliPath = require.resolve('@farmslot/agent-runtime/scripts/acceptance-cli.cjs');
const cjsLedger = require('@farmslot/agent-runtime/scripts/acceptance-ledger.cjs') as {
  handoffAcceptanceCriteria(
    taskDir: string,
  ): Array<{ id: string; text: string; proofMode?: string }>;
  transferEngineClaims(
    taskDir: string,
    claimsPath: string,
    tracePath: string,
    selectedClaims?: unknown,
  ): unknown;
  setDerivedClaims(taskDir: string, claims: RecipeClaimLedger): unknown;
};

const manifest: RecipeActionManifestDocument = {
  $schema: RECIPE_ACTION_MANIFEST_SCHEMA_URL,
  actions: {
    command: {
      description: 'Run a shell command.',
      schema: {
        type: 'object',
        properties: { cmd: { type: 'string' } },
        required: ['cmd'],
        additionalProperties: false,
      },
      examples: [{ action: 'command', cmd: 'printf ok', intent: 'Observe output.', next: 'done' }],
    },
    assert_output: {
      description: 'Assert command output.',
      schema: {
        type: 'object',
        properties: { source: { type: 'string' }, contains: { type: 'string' } },
        required: ['source', 'contains'],
        additionalProperties: false,
      },
      examples: [
        {
          action: 'assert_output',
          source: 'observe',
          contains: 'ok',
          intent: 'Verify output.',
          next: 'done',
        },
      ],
    },
    end: { description: 'Finish.', examples: [{ action: 'end', status: 'pass' }] },
  },
};

function setupTask(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-ledger-e2e-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const taskDir = path.join(root, 'temp', 'tasks', 'feat-42');
  fs.mkdirSync(path.join(taskDir, 'inputs'), { recursive: true });
  fs.mkdirSync(path.join(taskDir, 'artifacts'), { recursive: true });
  const handoff = buildHandoffMetadata({
    attemptId: 'eng-ledger-run',
    surface: 'test',
    project: 'example',
    flow: 'dev',
    title: 'Project runner acceptance ledger',
    sourceKind: 'text',
    acceptanceCriteria: ['The project runner proves AC-1 via live output.'],
    terminalContract: builtinTerminalContract('dev'),
  });
  fs.writeFileSync(path.join(taskDir, 'inputs', 'handoff.json'), JSON.stringify(handoff));
  const recipe = {
    $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
    proofTargets: [
      { id: 'AC-1', claim: 'The project runner proves AC-1 via live output.', proofMode: 'state' },
    ],
    workflow: {
      entry: 'observe',
      nodes: {
        observe: {
          action: 'command',
          cmd: 'printf verified',
          intent: 'Run project command.',
          next: 'check',
        },
        check: {
          action: 'assert_output',
          source: 'observe',
          contains: 'verified',
          intent: 'Confirm verified output.',
          proves: ['AC-1'],
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      },
    },
  };
  const recipePath = path.join(taskDir, 'artifacts', 'recipe.json');
  const manifestPath = path.join(root, 'manifest.json');
  fs.writeFileSync(recipePath, `${JSON.stringify(recipe, null, 2)}\n`);
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { root, taskDir, recipePath, manifestPath };
}

function writeAttemptPackage(
  taskDir: string,
  attemptName: string,
  ledger: RecipeClaimLedger,
): { claimsPath: string; tracePath: string } {
  const attemptDir = path.join(taskDir, 'artifacts', 'recipe-runs', attemptName);
  fs.mkdirSync(attemptDir, { recursive: true });
  const tracePath = path.join(attemptDir, 'trace.json');
  const claimsPath = path.join(attemptDir, 'acceptance-status.json');
  fs.writeFileSync(tracePath, JSON.stringify({ entries: [] }));
  fs.writeFileSync(claimsPath, JSON.stringify(ledger, null, 2));
  return { claimsPath, tracePath };
}

function makeClaimRow(
  row: Pick<
    RecipeClaimLedger['criteria'][number],
    'id' | 'text' | 'proofMode' | 'verdict' | 'evidence' | 'recipeNodes'
  >,
): RecipeClaimLedger['criteria'][number] {
  return {
    ...row,
    kind: 'acceptance',
    assertionIndices: row.recipeNodes.length ? [0] : [],
    timing: 'outside-recording',
    moments: [],
  };
}

function makeLedger(
  recipeRunId: string,
  criteria: RecipeClaimLedger['criteria'],
): RecipeClaimLedger {
  return {
    schemaVersion: 2,
    recipeRunId,
    criteria,
    recording: { status: 'not-required', segments: [] },
  };
}

test('project recipe runner with RECIPE_TASK_DIR writes ledger so ac render succeeds', async (t) => {
  const { root, taskDir, recipePath } = setupTask(t);
  const runner = createRecipeRunner({
    actionManifest: manifest,
    adapters: createStandardCoreAdapters({ actions: ['command', 'assert_output', 'end'] }),
    defaultSource: { kind: 'operator', trust: 'trusted', name: 'project-runner' },
  });
  const attemptDir = path.join(taskDir, 'artifacts', 'recipe-runs', 'live-attempt');
  const result = await runner.run({
    projectRoot: root,
    artifactsDir: attemptDir,
    recipePath,
    env: { ...process.env, RECIPE_TASK_DIR: taskDir, FARMSLOT_RECIPE_UNBOUND: undefined },
  });
  assert.equal(result.status, 'pass');

  const rendered = execFileSync(
    process.execPath,
    [acceptanceCliPath, 'render', '--task-dir', taskDir],
    { encoding: 'utf8' },
  );
  assert.match(rendered, /AC-1/);
  assert.match(rendered, /PROVEN/);
  assert.doesNotMatch(rendered, /no acceptance ledger/i);
});

test('recipe-runner CLI run with RECIPE_TASK_DIR writes ledger so ac render succeeds', async (t) => {
  const { root, taskDir, recipePath, manifestPath } = setupTask(t);
  const prevTask = process.env.RECIPE_TASK_DIR;
  const prevUnbound = process.env.FARMSLOT_RECIPE_UNBOUND;
  process.env.RECIPE_TASK_DIR = taskDir;
  delete process.env.FARMSLOT_RECIPE_UNBOUND;
  t.after(() => {
    if (prevTask === undefined) delete process.env.RECIPE_TASK_DIR;
    else process.env.RECIPE_TASK_DIR = prevTask;
    if (prevUnbound === undefined) delete process.env.FARMSLOT_RECIPE_UNBOUND;
    else process.env.FARMSLOT_RECIPE_UNBOUND = prevUnbound;
  });

  await runRecipeRunnerCli([
    'run',
    recipePath,
    '--action-manifest',
    manifestPath,
    '--project-root',
    root,
  ]);

  const rendered = execFileSync(
    process.execPath,
    [acceptanceCliPath, 'render', '--task-dir', taskDir],
    { encoding: 'utf8' },
  );
  assert.match(rendered, /AC-1/);
  assert.match(rendered, /PROVEN/);
  assert.doesNotMatch(rendered, /no acceptance ledger/i);
});

test('task-acceptance.ts matches acceptance-ledger.cjs across state, review, inherited, QA-merge, and refusals', (t) => {
  const makePair = () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-parity-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const tsDir = path.join(base, 'ts-task');
    const cjsDir = path.join(base, 'cjs-task');
    for (const dir of [tsDir, cjsDir]) {
      fs.mkdirSync(path.join(dir, 'inputs'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'artifacts'), { recursive: true });
    }
    return { tsDir, cjsDir };
  };

  // 1. State + registered review proofMode parity
  {
    const { tsDir, cjsDir } = makePair();
    const handoff = {
      attemptId: 'run-review-1',
      project: 'example',
      flow: 'dev',
      task: { acceptanceCriteria: ['Runtime state check passes.'] },
    };
    const registration = {
      schemaVersion: 1,
      generation: 0,
      registration: {
        schemaVersion: 1,
        runId: 'run-review-1',
        revision: 1,
        original: [{ id: 'AC-1', text: 'Runtime state check passes.' }],
        derived: [
          {
            id: 'AC-2',
            text: 'Code review checks lock handling.',
            proofMode: 'review',
            source: {
              kind: 'review-comment',
              sourceId: 'comment:7',
              sourceVersion: '1',
              obligationIndex: 0,
            },
          },
        ],
        units: [],
      },
    };
    const ledger = makeLedger('exec-1', [
      makeClaimRow({
        id: 'AC-1',
        text: 'Runtime state check passes.',
        proofMode: 'state',
        verdict: 'proven',
        evidence: ['trace.json'],
        recipeNodes: ['check'],
      }),
      makeClaimRow({
        id: 'AC-2',
        text: 'Code review checks lock handling.',
        proofMode: 'review',
        verdict: 'awaiting-review',
        evidence: ['trace.json'],
        recipeNodes: [],
      }),
    ]);
    for (const dir of [tsDir, cjsDir]) {
      fs.writeFileSync(path.join(dir, 'inputs/handoff.json'), JSON.stringify(handoff));
      fs.writeFileSync(
        path.join(dir, 'inputs/acceptance-registration.json'),
        JSON.stringify(registration),
      );
    }
    assert.deepEqual(
      loadBoundTaskClaims(tsDir),
      cjsLedger.handoffAcceptanceCriteria(cjsDir).map(({ id, text, proofMode }) => ({
        id,
        claim: text,
        ...(proofMode ? { proofMode } : {}),
      })),
    );
    const tsPkg = writeAttemptPackage(tsDir, 'a1', ledger);
    const cjsPkg = writeAttemptPackage(cjsDir, 'a1', ledger);
    syncTaskAcceptanceLedger(tsDir, {
      status: 'pass',
      claimsPath: tsPkg.claimsPath,
      tracePath: tsPkg.tracePath,
      claims: ledger,
    });
    cjsLedger.transferEngineClaims(cjsDir, cjsPkg.claimsPath, cjsPkg.tracePath);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(tsDir, 'artifacts/acceptance-status.json'), 'utf8')),
      JSON.parse(fs.readFileSync(path.join(cjsDir, 'artifacts/acceptance-status.json'), 'utf8')),
    );
  }

  // 2. Inherited acceptance parity (pr-complete)
  {
    const { tsDir, cjsDir } = makePair();
    const handoff = {
      attemptId: 'child-run-2',
      project: 'example',
      flow: 'pr-complete',
      task: { acceptanceCriteria: ['Parent proved AC-1.'] },
    };
    const registration = {
      schemaVersion: 1,
      generation: 0,
      registration: {
        schemaVersion: 1,
        runId: 'child-run-2',
        revision: 1,
        original: [{ id: 'AC-1', text: 'Parent proved AC-1.' }],
        derived: [
          {
            id: 'AC-2',
            text: 'Follow-up check passes.',
            proofMode: 'state',
            source: {
              kind: 'review-comment',
              sourceId: 'comment:8',
              sourceVersion: '1',
              obligationIndex: 0,
            },
          },
        ],
        units: [],
      },
    };
    const inherited = {
      schemaVersion: 1,
      source: 'parent-run',
      parentRunId: 'parent-run-1',
      childRunId: 'child-run-2',
      project: 'example',
      headSha: 'abcdef1234',
      ledgerHash: 'a'.repeat(64),
      criteria: [{ id: 'AC-1', text: 'Parent proved AC-1.' }],
    };
    const ledger = makeLedger('exec-child', [
      makeClaimRow({
        id: 'AC-2',
        text: 'Follow-up check passes.',
        proofMode: 'state',
        verdict: 'proven',
        evidence: ['trace.json'],
        recipeNodes: ['check'],
      }),
    ]);
    for (const dir of [tsDir, cjsDir]) {
      fs.writeFileSync(path.join(dir, 'inputs/handoff.json'), JSON.stringify(handoff));
      fs.writeFileSync(
        path.join(dir, 'inputs/acceptance-registration.json'),
        JSON.stringify(registration),
      );
      fs.writeFileSync(
        path.join(dir, 'inputs/inherited-acceptance.json'),
        JSON.stringify(inherited),
      );
      fs.writeFileSync(path.join(dir, 'inputs/worker-terminal-contract.json'), JSON.stringify({}));
    }
    const tsPkg = writeAttemptPackage(tsDir, 'child-1', ledger);
    const cjsPkg = writeAttemptPackage(cjsDir, 'child-1', ledger);
    syncTaskAcceptanceLedger(tsDir, {
      status: 'pass',
      claimsPath: tsPkg.claimsPath,
      tracePath: tsPkg.tracePath,
      claims: ledger,
    });
    cjsLedger.transferEngineClaims(cjsDir, cjsPkg.claimsPath, cjsPkg.tracePath);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(tsDir, 'artifacts/acceptance-status.json'), 'utf8')),
      JSON.parse(fs.readFileSync(path.join(cjsDir, 'artifacts/acceptance-status.json'), 'utf8')),
    );
  }

  // 3. QA multi-case merge parity
  {
    const { tsDir, cjsDir } = makePair();
    const handoff = {
      attemptId: 'qa-run-1',
      project: 'example',
      flow: 'qa',
      task: { acceptanceCriteria: ['Case 1 passes.', 'Case 2 passes.'] },
    };
    const case1 = makeLedger('exec-case-1', [
      makeClaimRow({
        id: 'AC-1',
        text: 'Case 1 passes.',
        proofMode: 'state',
        verdict: 'proven',
        evidence: ['trace.json'],
        recipeNodes: ['c1'],
      }),
      makeClaimRow({
        id: 'AC-2',
        text: 'Case 2 passes.',
        proofMode: 'state',
        verdict: 'missing',
        evidence: ['trace.json'],
        recipeNodes: [],
      }),
    ]);
    const case2 = makeLedger('exec-case-2', [
      makeClaimRow({
        id: 'AC-1',
        text: 'Case 1 passes.',
        proofMode: 'state',
        verdict: 'missing',
        evidence: ['trace.json'],
        recipeNodes: [],
      }),
      makeClaimRow({
        id: 'AC-2',
        text: 'Case 2 passes.',
        proofMode: 'state',
        verdict: 'proven',
        evidence: ['trace.json'],
        recipeNodes: ['c2'],
      }),
    ]);
    for (const dir of [tsDir, cjsDir]) {
      fs.writeFileSync(path.join(dir, 'inputs/handoff.json'), JSON.stringify(handoff));
    }
    const ts1 = writeAttemptPackage(tsDir, 'case-1', case1);
    const cjs1 = writeAttemptPackage(cjsDir, 'case-1', case1);
    syncTaskAcceptanceLedger(tsDir, {
      status: 'pass',
      claimsPath: ts1.claimsPath,
      tracePath: ts1.tracePath,
      claims: case1,
    });
    cjsLedger.transferEngineClaims(cjsDir, cjs1.claimsPath, cjs1.tracePath);

    const ts2 = writeAttemptPackage(tsDir, 'case-2', case2);
    const cjs2 = writeAttemptPackage(cjsDir, 'case-2', case2);
    syncTaskAcceptanceLedger(tsDir, {
      status: 'pass',
      claimsPath: ts2.claimsPath,
      tracePath: ts2.tracePath,
      claims: case2,
    });
    cjsLedger.transferEngineClaims(cjsDir, cjs2.claimsPath, cjs2.tracePath);

    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(tsDir, 'artifacts/acceptance-status.json'), 'utf8')),
      JSON.parse(fs.readFileSync(path.join(cjsDir, 'artifacts/acceptance-status.json'), 'utf8')),
    );
  }

  // 4. Refusal parity (assertEvidencePath + mismatched claim + unknown claim + bad schema)
  {
    const { tsDir, cjsDir } = makePair();
    const handoff = {
      attemptId: 'refuse-run',
      project: 'example',
      flow: 'dev',
      task: { acceptanceCriteria: ['Registered AC-1.'] },
    };
    for (const dir of [tsDir, cjsDir]) {
      fs.writeFileSync(path.join(dir, 'inputs/handoff.json'), JSON.stringify(handoff));
    }
    for (const badPath of ['/etc/passwd', '../escape.json', 'artifacts/missing.json']) {
      assert.throws(() => assertEvidencePath(tsDir, badPath), TaskAcceptanceRefusal);
      const badEvidence = makeLedger('exec-ev', [
        makeClaimRow({
          id: 'AC-1',
          text: 'Registered AC-1.',
          proofMode: 'state',
          verdict: 'proven',
          evidence: [badPath],
          recipeNodes: ['n1'],
        }),
      ]);
      assert.throws(() => cjsLedger.setDerivedClaims(cjsDir, badEvidence), /evidence path/);
    }
    const badClaims = makeLedger('exec-bad', [
      makeClaimRow({
        id: 'AC-1',
        text: 'Registered AC-1.',
        proofMode: 'state',
        verdict: 'proven',
        evidence: ['trace.json'],
        recipeNodes: ['n1'],
      }),
      makeClaimRow({
        id: 'AC-99',
        text: 'Unknown AC.',
        proofMode: 'state',
        verdict: 'proven',
        evidence: ['trace.json'],
        recipeNodes: ['n1'],
      }),
    ]);
    const tsPkg = writeAttemptPackage(tsDir, 'bad-1', badClaims);
    const cjsPkg = writeAttemptPackage(cjsDir, 'bad-1', badClaims);
    assert.throws(
      () =>
        syncTaskAcceptanceLedger(tsDir, {
          status: 'pass',
          claimsPath: tsPkg.claimsPath,
          tracePath: tsPkg.tracePath,
          claims: badClaims,
        }),
      /Unknown task claim AC-99/,
    );
    assert.throws(
      () => cjsLedger.transferEngineClaims(cjsDir, cjsPkg.claimsPath, cjsPkg.tracePath),
      /Unknown task claim AC-99/,
    );
  }
});

test('hosted CLI handleRun surfaces the static helper path rule before execution', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rcmd-hosted-cli-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const manifestPath = path.join(root, 'manifest.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(
    path.join(root, 'provider.mjs'),
    `
    export function createProvider() {
      return {
        runtime: {
          id: 'headless', sdkVersion: 1, headless: true,
          runtimeStatus: async () => ({ decision: 'ready', reasons: [] }),
          resolveSlotPorts() {}, logSources: () => [], appLogSource: () => null,
          devServer: {}, hints: {}, harness: {}, runtimeContext: {},
          launch: async () => { throw new Error('unexpected launch'); },
          actions: {
            manifestPath: () => ${JSON.stringify(manifestPath)},
            semantic: [],
            cdpTarget: { transport: 'none' },
          },
        },
      };
    }
    `,
  );
  const config = {
    name: 'example',
    paths: { runtimeDir: 'runtime', artifactDir: 'artifacts' },
    recipe: { adapter: 'headless', provider: { module: 'provider.mjs' } },
  } as ProjectConfig;

  const cases: Array<[string, string]> = [
    ['git-show-ref.json', 'git show HEAD:packages/core/src/index.ts'],
    ['shell-interp.json', 'bash "$(git rev-parse --show-toplevel)/scripts/check.sh"'],
  ];
  for (const [name, cmd] of cases) {
    fs.writeFileSync(
      path.join(root, name),
      JSON.stringify({
        $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
        workflow: {
          entry: 'run',
          nodes: {
            run: { action: 'command', cmd, intent: 'Run check.', next: 'done' },
            done: { action: 'end', status: 'pass' },
          },
        },
      }),
    );
  }
  for (const [name] of cases) {
    const recipePath = path.join(root, name);
    await assert.rejects(
      withProjectRecipeHost(
        { cwd: root, tokens: [], projects: [{ config, root }], command: 'run' },
        ({ engine }) =>
          handleRun([recipePath, '--adapter', 'headless', '--target', root], { engine }),
      ),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(
          error.message.includes(EXPECTED_HELPER_RULE),
          `hosted handleRun (${name}) must include helper rule; got: ${error.message}`,
        );
        return true;
      },
    );
  }
});
