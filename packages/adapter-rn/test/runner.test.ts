import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import type { RecipeClaimLedger } from '@farmslot/protocol';
import { RecipeTrustError } from '@farmslot/recipe-runner';

import { runExpoRecipeDocument } from '../src/runner.js';

test('native host transports only successful selected task claims', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'farmslot-native-task-recipe-'));
  const taskDir = path.join(root, 'task');
  const appRoot = path.join(root, 'app');
  const artifacts = path.join(taskDir, 'artifacts');
  const recipePath = path.join(root, 'recipe.json');
  const manifestPath = fileURLToPath(
    new URL('../templates/scripts/agentic/recipe/action-manifest.json', import.meta.url),
  );
  const previousTask = process.env.RECIPE_TASK_DIR;
  const previousPlatform = process.env.PLATFORM;
  const claim = 'The command observes one.';
  process.env.RECIPE_TASK_DIR = taskDir;
  process.env.PLATFORM = 'web';
  try {
    await mkdir(appRoot);
    await mkdir(path.join(taskDir, 'inputs'), { recursive: true });
    await mkdir(path.join(artifacts, 'recipe-runs'), { recursive: true });
    await writeFile(
      path.join(taskDir, 'inputs/handoff.json'),
      JSON.stringify({ task: { acceptanceCriteria: [claim] } }),
    );
    const recipe = {
      $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
      description: 'Prove a registered task criterion through an executed output assertion.',
      proofTargets: [{ id: 'AC-1', claim, proofMode: 'state' }],
      workflow: {
        entry: 'read',
        nodes: {
          read: { action: 'command', intent: 'Observe output', cmd: 'printf one', next: 'check' },
          check: {
            action: 'assert_output',
            intent: 'Check output',
            source: 'read',
            contains: 'one',
            proves: ['AC-1'],
            next: 'done',
          },
          done: { action: 'end', status: 'pass' },
        },
      },
    };
    await writeFile(recipePath, JSON.stringify(recipe));
    const invoke = (artifactsDir: string) =>
      runExpoRecipeDocument(recipePath, { projectRoot: appRoot, manifestPath, artifactsDir });
    const result = await invoke(path.join(artifacts, 'recipe-runs/first'));
    assert.equal(result.status, 'pass');
    const ledgerFile = path.join(artifacts, 'acceptance-status.json');
    const pointerFile = path.join(artifacts, 'latest-valid-recipe-run.json');
    const ledgerBytes = await readFile(ledgerFile, 'utf8');
    const pointerBytes = await readFile(pointerFile, 'utf8');
    const ledger = JSON.parse(ledgerBytes) as RecipeClaimLedger;
    assert.equal(ledger.recipeRunId, result.claims.recipeRunId);
    assert.equal(ledger.criteria[0].verdict, 'proven');
    assert.ok(
      ledger.criteria[0].evidence.every((file) => file.startsWith('artifacts/recipe-runs/first/')),
    );
    assert.deepEqual(JSON.parse(await readFile(result.claimsPath, 'utf8')), result.claims);

    recipe.workflow.nodes.check.contains = 'two';
    await writeFile(recipePath, JSON.stringify(recipe));
    assert.equal((await invoke(path.join(artifacts, 'recipe-runs/failed'))).status, 'fail');
    recipe.workflow.nodes.check.contains = 'one';
    await writeFile(recipePath, JSON.stringify(recipe));
    assert.equal((await invoke(path.join(root, 'diagnostic'))).status, 'pass');
    assert.equal(await readFile(ledgerFile, 'utf8'), ledgerBytes);
    assert.equal(await readFile(pointerFile, 'utf8'), pointerBytes);
  } finally {
    if (previousTask === undefined) delete process.env.RECIPE_TASK_DIR;
    else process.env.RECIPE_TASK_DIR = previousTask;
    if (previousPlatform === undefined) delete process.env.PLATFORM;
    else process.env.PLATFORM = previousPlatform;
    await rm(root, { recursive: true, force: true });
  }
});

test('native host writes registered review and state claims once via single host owner', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'farmslot-native-review-claim-'));
  const taskDir = path.join(root, 'task');
  const appRoot = path.join(root, 'app');
  const artifacts = path.join(taskDir, 'artifacts');
  const recipePath = path.join(root, 'recipe.json');
  const manifestPath = fileURLToPath(
    new URL('../templates/scripts/agentic/recipe/action-manifest.json', import.meta.url),
  );
  const previousTask = process.env.RECIPE_TASK_DIR;
  const previousPlatform = process.env.PLATFORM;
  const claim = 'The command observes one.';
  process.env.RECIPE_TASK_DIR = taskDir;
  process.env.PLATFORM = 'web';
  try {
    await mkdir(appRoot);
    await mkdir(path.join(taskDir, 'inputs'), { recursive: true });
    await mkdir(path.join(artifacts, 'recipe-runs'), { recursive: true });
    await writeFile(
      path.join(taskDir, 'inputs/handoff.json'),
      JSON.stringify({ attemptId: 'expo-review-1', task: { acceptanceCriteria: [claim] } }),
    );
    await writeFile(
      path.join(taskDir, 'inputs/acceptance-registration.json'),
      JSON.stringify({
        schemaVersion: 1,
        generation: 0,
        registration: {
          schemaVersion: 1,
          runId: 'expo-review-1',
          revision: 1,
          original: [{ id: 'AC-1', text: claim }],
          derived: [
            {
              id: 'AC-2',
              text: 'Code review verifies single writer.',
              proofMode: 'review',
              source: {
                kind: 'review-comment',
                sourceId: 'comment:1',
                sourceVersion: '1',
                obligationIndex: 0,
              },
            },
          ],
          units: [],
        },
      }),
    );
    await writeFile(
      recipePath,
      JSON.stringify({
        $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
        description: 'Prove AC-1 while preserving registered review AC-2.',
        proofTargets: [{ id: 'AC-1', claim, proofMode: 'state' }],
        workflow: {
          entry: 'read',
          nodes: {
            read: { action: 'command', intent: 'Observe output', cmd: 'printf one', next: 'check' },
            check: {
              action: 'assert_output',
              intent: 'Check output',
              source: 'read',
              contains: 'one',
              proves: ['AC-1'],
              next: 'done',
            },
            done: { action: 'end', status: 'pass' },
          },
        },
      }),
    );
    const result = await runExpoRecipeDocument(recipePath, {
      projectRoot: appRoot,
      manifestPath,
      artifactsDir: path.join(artifacts, 'recipe-runs/review-run'),
    });
    assert.equal(result.status, 'pass');
    const ledger = JSON.parse(
      await readFile(path.join(artifacts, 'acceptance-status.json'), 'utf8'),
    ) as RecipeClaimLedger;
    const pointer = JSON.parse(
      await readFile(path.join(artifacts, 'latest-valid-recipe-run.json'), 'utf8'),
    ) as { relativeArtifactRoot: string };
    assert.equal(pointer.relativeArtifactRoot, 'recipe-runs/review-run');
    const ac1 = ledger.criteria.find((row) => row.id === 'AC-1');
    const ac2 = ledger.criteria.find((row) => row.id === 'AC-2');
    assert.equal(ac1?.verdict, 'proven');
    assert.equal(ac2?.proofMode, 'review');
    assert.equal(ac2?.verdict, 'awaiting-review');
  } finally {
    if (previousTask === undefined) delete process.env.RECIPE_TASK_DIR;
    else process.env.RECIPE_TASK_DIR = previousTask;
    if (previousPlatform === undefined) delete process.env.PLATFORM;
    else process.env.PLATFORM = previousPlatform;
    await rm(root, { recursive: true, force: true });
  }
});

test('runExpoRecipeDocument exports FARMSLOT_AGENT_DEVICE_SESSION to command nodes and restores env on close', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'farmslot-rn-session-env-'));
  const appRoot = path.join(root, 'app');
  const recipePath = path.join(root, 'recipe.json');
  const manifestPath = fileURLToPath(
    new URL('../templates/scripts/agentic/recipe/action-manifest.json', import.meta.url),
  );
  const savedEnv = {
    PLATFORM: process.env.PLATFORM,
    IOS_SIMULATOR: process.env.IOS_SIMULATOR,
    FARMSLOT_RECIPE_APP_ID: process.env.FARMSLOT_RECIPE_APP_ID,
    FARMSLOT_SLOT_ID: process.env.FARMSLOT_SLOT_ID,
    FARMSLOT_AGENT_DEVICE_SESSION: process.env.FARMSLOT_AGENT_DEVICE_SESSION,
    FARMSLOT_AGENT_DEVICE_STATE_DIR: process.env.FARMSLOT_AGENT_DEVICE_STATE_DIR,
  };
  process.env.PLATFORM = 'ios';
  process.env.IOS_SIMULATOR = '11111111-2222-3333-4444-555555555555';
  process.env.FARMSLOT_RECIPE_APP_ID = 'net.siteed.farmslot.development';
  process.env.FARMSLOT_SLOT_ID = 'slot-test';
  process.env.FARMSLOT_AGENT_DEVICE_SESSION = 'foreign-caller-override';
  delete process.env.FARMSLOT_AGENT_DEVICE_STATE_DIR;
  try {
    await mkdir(appRoot);
    await writeFile(
      recipePath,
      JSON.stringify({
        $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
        description: 'Verify runner exports exact agent-device session identity to command nodes.',
        workflow: {
          entry: 'print-session',
          nodes: {
            'print-session': {
              action: 'command',
              intent: 'Read exported session identity',
              cmd: 'printf "%s" "$FARMSLOT_AGENT_DEVICE_SESSION"',
              next: 'check',
            },
            check: {
              action: 'assert_output',
              intent: 'Verify session includes slot and runner pid',
              source: 'print-session',
              contains: `farmslot-slot-test-${process.pid}`,
              next: 'done',
            },
            done: { action: 'end', status: 'pass' },
          },
        },
      }),
    );
    const result = await runExpoRecipeDocument(recipePath, {
      projectRoot: appRoot,
      manifestPath,
      artifactsDir: path.join(root, 'artifacts'),
    });
    assert.equal(result.status, 'pass');
    assert.equal(process.env.FARMSLOT_AGENT_DEVICE_SESSION, 'foreign-caller-override');
    assert.equal(process.env.FARMSLOT_AGENT_DEVICE_STATE_DIR, undefined);

    // Cross-process approval stability: an untrusted native recipe with a restricted command
    // action produces the same approval digest across different OS processes (different
    // PID-scoped FARMSLOT_AGENT_DEVICE_SESSION) while keeping FARMSLOT_AGENT_DEVICE_STATE_DIR pinned.
    const savedTrustSource = process.env.FARMSLOT_RECIPE_SOURCE_TRUST;
    const savedTrustKind = process.env.FARMSLOT_RECIPE_SOURCE_KIND;
    const savedApproval = process.env.FARMSLOT_RECIPE_APPROVE_PLAN;
    const untrustedRecipePath = path.join(root, 'untrusted-recipe.json');
    await writeFile(
      untrustedRecipePath,
      JSON.stringify({
        $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
        description: 'Verify cross-process approval for native command node.',
        workflow: {
          entry: 'print-session',
          nodes: {
            'print-session': {
              action: 'command',
              intent: 'Read exported session identity',
              cmd: 'printf "%s" "$FARMSLOT_AGENT_DEVICE_SESSION"',
              next: 'check',
            },
            check: {
              action: 'assert_output',
              intent: 'Verify session prefix matches slot',
              source: 'print-session',
              contains: 'farmslot-slot-test-',
              next: 'done',
            },
            done: { action: 'end', status: 'pass' },
          },
        },
      }),
    );
    const untrustedArtifacts = path.join(root, 'untrusted-artifacts');
    process.env.FARMSLOT_RECIPE_SOURCE_TRUST = 'untrusted';
    process.env.FARMSLOT_RECIPE_SOURCE_KIND = 'recipe-file';
    delete process.env.FARMSLOT_RECIPE_APPROVE_PLAN;
    try {
      let planDigest = '';
      await assert.rejects(
        runExpoRecipeDocument(untrustedRecipePath, {
          projectRoot: appRoot,
          manifestPath,
          artifactsDir: untrustedArtifacts,
        }),
        (error: unknown) => {
          assert.ok(error instanceof RecipeTrustError);
          assert.equal(error.code, 'RECIPE_TRUST_REQUIRED');
          planDigest = error.failure.recipeDigest ?? '';
          return true;
        },
      );
      assert.match(planDigest, /^sha256:[a-f0-9]{64}$/u);
      // Execute in a separate Node child process (a brand-new PID and therefore a brand-new
      // FARMSLOT_AGENT_DEVICE_SESSION) with the approved planDigest from this parent process.
      const { execFileSync } = await import('node:child_process');
      const runnerModuleUrl = new URL('../src/runner.ts', import.meta.url).href;
      const childOutput = execFileSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '-e',
          `import { runExpoRecipeDocument } from ${JSON.stringify(runnerModuleUrl)};
           const res = await runExpoRecipeDocument(${JSON.stringify(untrustedRecipePath)}, {
             projectRoot: ${JSON.stringify(appRoot)},
             manifestPath: ${JSON.stringify(manifestPath)},
             artifactsDir: ${JSON.stringify(untrustedArtifacts)},
           });
           console.log(JSON.stringify({ status: res.status, pid: process.pid }));`,
        ],
        {
          cwd: path.resolve(fileURLToPath(new URL('..', import.meta.url))),
          encoding: 'utf8',
          env: {
            ...process.env,
            FARMSLOT_RECIPE_SOURCE_TRUST: 'untrusted',
            FARMSLOT_RECIPE_SOURCE_KIND: 'recipe-file',
            FARMSLOT_RECIPE_APPROVE_PLAN: planDigest,
          },
        },
      ).trim();
      const parsedChild = JSON.parse(childOutput.split('\n').at(-1) ?? '{}') as {
        status?: string;
        pid?: number;
      };
      assert.equal(parsedChild.status, 'pass');
      assert.notEqual(parsedChild.pid, process.pid);

      // Changing only the device state directory (keeping artifactsDir identical to the
      // approved plan) must invalidate the approval.
      process.env.FARMSLOT_RECIPE_APPROVE_PLAN = planDigest;
      process.env.FARMSLOT_AGENT_DEVICE_STATE_DIR = path.join(root, 'other-state-dir');
      await assert.rejects(
        runExpoRecipeDocument(untrustedRecipePath, {
          projectRoot: appRoot,
          manifestPath,
          artifactsDir: untrustedArtifacts,
        }),
        (error: unknown) =>
          error instanceof RecipeTrustError && error.code === 'RECIPE_APPROVAL_MISMATCH',
      );

      // A relative FARMSLOT_AGENT_DEVICE_STATE_DIR must be resolved to an absolute path
      // once in the runner so command nodes running from projectRoot see the same directory
      // as the native transport and approval digest.
      delete process.env.FARMSLOT_RECIPE_APPROVE_PLAN;
      delete process.env.FARMSLOT_RECIPE_SOURCE_TRUST;
      delete process.env.FARMSLOT_RECIPE_SOURCE_KIND;
      const expectedAbsStateDir = path.join(root, 'relative-state-dir');
      const relativeStateDir = path.relative(process.cwd(), expectedAbsStateDir);
      const relativeRecipePath = path.join(root, 'relative-state-dir-recipe.json');
      await writeFile(
        relativeRecipePath,
        JSON.stringify({
          $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
          description: 'Verify relative FARMSLOT_AGENT_DEVICE_STATE_DIR is resolved before export.',
          workflow: {
            entry: 'print-state-dir',
            nodes: {
              'print-state-dir': {
                action: 'command',
                intent: 'Print exported state dir',
                cmd: 'printf "STATE_DIR=%s:" "$FARMSLOT_AGENT_DEVICE_STATE_DIR"',
                next: 'check-state-dir',
              },
              'check-state-dir': {
                action: 'assert_output',
                intent: 'Verify state dir is resolved absolute path',
                source: 'print-state-dir',
                contains: `STATE_DIR=${path.resolve(relativeStateDir)}:`,
                next: 'done',
              },
              done: { action: 'end', status: 'pass' },
            },
          },
        }),
      );
      process.env.FARMSLOT_AGENT_DEVICE_STATE_DIR = relativeStateDir;
      const relativeArtifacts = path.join(root, 'artifacts-relative');
      const relativeResult = await runExpoRecipeDocument(relativeRecipePath, {
        projectRoot: appRoot,
        manifestPath,
        artifactsDir: relativeArtifacts,
      });
      assert.equal(relativeResult.status, 'pass');
    } finally {
      if (savedTrustSource === undefined) delete process.env.FARMSLOT_RECIPE_SOURCE_TRUST;
      else process.env.FARMSLOT_RECIPE_SOURCE_TRUST = savedTrustSource;
      if (savedTrustKind === undefined) delete process.env.FARMSLOT_RECIPE_SOURCE_KIND;
      else process.env.FARMSLOT_RECIPE_SOURCE_KIND = savedTrustKind;
      if (savedApproval === undefined) delete process.env.FARMSLOT_RECIPE_APPROVE_PLAN;
      else process.env.FARMSLOT_RECIPE_APPROVE_PLAN = savedApproval;
    }
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});
