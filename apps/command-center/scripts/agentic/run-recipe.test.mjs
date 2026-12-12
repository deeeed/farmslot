import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';

import { validateRecipeActionManifestDocument } from '@farmslot/protocol';
import { createRecipeRunner } from '@farmslot/recipe-runner';
import { createStandardCoreAdapters } from '@farmslot/recipe-runner/adapters/core';

import { signInRecipePage } from './gateway-sign-in.mjs';
import {
  COMMAND_CENTER_RECIPE_SOURCE,
  commandCenterActionManifest,
  commandCenterHudNode,
  commandCenterRecipeParams,
  recipeGraphUsesAnyAction,
  recipeUsesAnyAction,
  runCommandCenterTaskRecipe,
  selectCommandCenterTarget,
} from './run-recipe.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const {
  acceptanceContractIssues,
} = require('@farmslot/agent-runtime/scripts/acceptance-ledger.cjs');

test('task recipes transport only the selected successful engine verdicts', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'farmslot-task-recipe-'));
  const taskDir = path.join(root, 'task');
  const artifacts = path.join(taskDir, 'artifacts');
  const claim = 'The command observes one.';
  try {
    await mkdir(path.join(taskDir, 'inputs'), { recursive: true });
    await mkdir(path.join(artifacts, 'recipe-runs'), { recursive: true });
    await writeFile(
      path.join(taskDir, 'inputs/handoff.json'),
      JSON.stringify({
        task: { acceptanceCriteria: [claim] },
      }),
    );
    const source = JSON.parse(
      await readFile(
        path.join(repoRoot, 'docs/examples/recipes/farmslot-v1.action-manifest.json'),
        'utf8',
      ),
    );
    const runner = createRecipeRunner({
      defaultSource: COMMAND_CENTER_RECIPE_SOURCE,
      actionManifest: commandCenterActionManifest(
        source,
        new Set(['command', 'assert_output', 'end']),
      ),
      adapters: createStandardCoreAdapters({ actions: ['command', 'assert_output', 'end'] }),
    });
    const recipe = {
      $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
      description: 'Prove the registered task through an executed output assertion.',
      proofTargets: [{ id: 'AC-1', claim, proofMode: 'state' }],
      workflow: {
        entry: 'read',
        nodes: {
          read: { action: 'command', intent: 'Observe output', cmd: 'printf one', next: 'assert' },
          assert: {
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
    const invoke = (recipeDocument, artifactsDir) =>
      runCommandCenterTaskRecipe(
        runner,
        {
          recipeDocument,
          adapter: 'core',
          artifactsDir,
          projectRoot: root,
        },
        'task',
      );
    const result = await invoke(recipe, path.join(artifacts, 'recipe-runs/first'));
    assert.equal(result.status, 'pass');
    const ledgerFile = path.join(artifacts, 'acceptance-status.json');
    const pointerFile = path.join(artifacts, 'latest-valid-recipe-run.json');
    const ledgerBytes = await readFile(ledgerFile, 'utf8');
    const pointerBytes = await readFile(pointerFile, 'utf8');
    const ledger = JSON.parse(ledgerBytes);
    assert.equal(ledger.recipeRunId, result.claims.recipeRunId);
    assert.equal(ledger.criteria[0].verdict, 'proven');
    assert.ok(
      ledger.criteria[0].evidence.every((file) => file.startsWith('artifacts/recipe-runs/first/')),
    );
    assert.deepEqual(acceptanceContractIssues(taskDir), []);
    assert.deepEqual(JSON.parse(await readFile(result.claimsPath, 'utf8')), result.claims);

    const failed = structuredClone(recipe);
    failed.workflow.nodes.assert.contains = 'two';
    assert.equal((await invoke(failed, path.join(artifacts, 'recipe-runs/failed'))).status, 'fail');
    assert.equal((await invoke(recipe, path.join(root, 'diagnostic'))).status, 'pass');
    assert.equal(await readFile(ledgerFile, 'utf8'), ledgerBytes);
    assert.equal(await readFile(pointerFile, 'utf8'), pointerBytes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('recipe authentication and HUD stay on the configured UI origin', () => {
  const unrelated = { id: 'unrelated', type: 'page', url: 'https://example.com/#prs' };
  const board = { id: 'board', type: 'page', url: 'http://localhost:5175/#prs' };
  const fleet = { id: 'fleet', type: 'page', url: 'http://localhost:5175/#fleet' };
  assert.equal(
    selectCommandCenterTarget([unrelated, board], 'http://localhost:5175', '').id,
    'board',
  );
  assert.equal(
    selectCommandCenterTarget([unrelated, fleet, board], 'http://localhost:5175', '#prs').id,
    'board',
  );
  assert.throws(
    () => selectCommandCenterTarget([unrelated], 'http://localhost:5175', '#prs'),
    /No Command Center tab/,
  );
});

test('Command Center derives a strict manifest for only its implemented actions', async () => {
  const manifest = JSON.parse(
    await readFile(
      path.join(repoRoot, 'docs/examples/recipes/farmslot-v1.action-manifest.json'),
      'utf8',
    ),
  );
  const filtered = commandCenterActionManifest(
    { ...manifest, pre_conditions: [{ id: 'removed-v1-field' }] },
    new Set(['ui.navigate', 'ui.wait_for', 'end']),
  );

  assert.equal(validateRecipeActionManifestDocument(filtered).status, 'valid');
  assert.deepEqual(Object.keys(filtered.actions), ['end', 'ui.navigate', 'ui.wait_for']);
  assert.ok(
    filtered.observers.every((observer) =>
      observer.default_for.every((action) =>
        new Set(['ui.navigate', 'ui.wait_for', 'end']).has(action),
      ),
    ),
  );
  assert.equal(Object.hasOwn(filtered, 'pre_conditions'), false);
});

test('Command Center passes declared runtime values through canonical recipe params', () => {
  const recipe = {
    paramsSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cdp_port: { type: 'number' },
        slot_id: { type: 'string' },
        run_id: { type: 'string' },
      },
    },
  };
  assert.deepEqual(
    commandCenterRecipeParams(
      recipe,
      { cdp_port: 9323, slot_id: 'slot-runtime', undeclared: 'ignored' },
      { slot_id: 'slot-explicit', run_id: 'run-123' },
    ),
    { cdp_port: 9323, slot_id: 'slot-explicit', run_id: 'run-123' },
  );
});

test('Command Center state-only recipes do not require a browser HUD', () => {
  const uiActions = new Set(['app.hud', 'ui.navigate', 'ui.screenshot']);
  assert.equal(
    recipeUsesAnyAction(
      { workflow: { nodes: { check: { action: 'command' }, done: { action: 'end' } } } },
      uiActions,
    ),
    false,
  );
  assert.equal(
    recipeUsesAnyAction({ workflow: { nodes: { visit: { action: 'ui.navigate' } } } }, uiActions),
    true,
  );
});

test('Command Center detects UI actions reachable only through called recipes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'farmslot-command-center-ui-graph-'));
  const library = path.join(root, 'recipe-library');
  try {
    await mkdir(path.join(library, 'recipes', 'task'), { recursive: true });
    await writeFile(
      path.join(library, 'recipes', 'task', 'ui-child.recipe.json'),
      `${JSON.stringify({
        $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
        description: 'Navigates the Command Center from a called recipe.',
        workflow: {
          entry: 'visit',
          nodes: {
            visit: {
              action: 'ui.navigate',
              intent: 'Open the task surface.',
              url: '#/tasks',
              next: 'done',
            },
            done: { action: 'end', status: 'pass' },
          },
        },
      })}\n`,
    );
    const recipe = {
      workflow: {
        entry: 'call',
        nodes: {
          call: { action: 'call', ref: 'task.ui-child', next: 'done' },
          done: { action: 'end', status: 'pass' },
        },
      },
    };
    const uiActions = new Set(['app.hud', 'ui.navigate', 'ui.screenshot']);

    assert.equal(recipeUsesAnyAction(recipe, uiActions), false);
    assert.equal(
      await recipeGraphUsesAnyAction(recipe, uiActions, [{ name: 'task-local', root: library }]),
      true,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Command Center runs an adjacent task recipe library without manual configuration', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'farmslot-command-center-task-recipe-'));
  const artifacts = path.join(root, 'artifacts');
  const library = path.join(artifacts, 'recipe-library');
  try {
    await mkdir(path.join(library, 'recipes', 'task'), { recursive: true });
    await writeFile(
      path.join(library, 'recipes', 'task', 'write.recipe.json'),
      `${JSON.stringify({
        $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
        description: 'Writes a task-local proof marker.',
        paramsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['marker'],
          properties: { marker: { type: 'string' } },
        },
        workflow: {
          entry: 'write',
          nodes: {
            write: {
              action: 'command',
              intent: 'Write the requested proof marker.',
              cmd: 'touch {{params.marker}}',
              next: 'done',
            },
            done: { action: 'end', status: 'pass' },
          },
        },
      })}\n`,
    );
    const recipePath = path.join(artifacts, 'recipe.json');
    const manifestPath = path.join(root, 'action-manifest.json');
    const sourceManifest = JSON.parse(
      await readFile(
        path.join(repoRoot, 'docs/examples/recipes/farmslot-v1.action-manifest.json'),
        'utf8',
      ),
    );
    await writeFile(
      manifestPath,
      `${JSON.stringify(
        commandCenterActionManifest(sourceManifest, new Set(['command', 'end'])),
      )}\n`,
    );
    await writeFile(
      recipePath,
      `${JSON.stringify({
        $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
        description: 'Calls a task-local proof recipe.',
        paramsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['marker'],
          properties: { marker: { type: 'string' } },
        },
        workflow: {
          entry: 'call',
          nodes: {
            call: {
              action: 'call',
              intent: 'Reuse the task-local proof boundary.',
              ref: 'task.write',
              params: { marker: '{{params.marker}}' },
              next: 'done',
            },
            done: { action: 'end', status: 'pass' },
          },
        },
      })}\n`,
    );

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        path.join(repoRoot, 'apps/command-center/scripts/agentic/run-recipe.mjs'),
        recipePath,
        '--project-root',
        root,
        '--artifacts-dir',
        path.join(artifacts, 'recipe-run'),
        '--action-manifest',
        manifestPath,
        '--input',
        'marker=command-center-proof.txt',
        '--cdp-port',
        '1',
        '--json',
      ],
      { cwd: repoRoot },
    );
    assert.match(stdout, /"status": "pass"/u);
    assert.equal(await readFile(path.join(root, 'command-center-proof.txt'), 'utf8'), '');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Command Center rejects gestures not declared for the web adapter before CDP access', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'farmslot-command-center-adapter-'));
  try {
    const manifest = JSON.parse(
      await readFile(
        path.join(repoRoot, 'apps/companion/scripts/agentic/recipe/action-manifest.json'),
        'utf8',
      ),
    );
    const manifestPath = path.join(root, 'action-manifest.json');
    const recipePath = path.join(root, 'recipe.json');
    await writeFile(
      manifestPath,
      `${JSON.stringify(commandCenterActionManifest(manifest, new Set(['end', 'ui.pan'])))}\n`,
    );
    await writeFile(
      recipePath,
      `${JSON.stringify({
        $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
        description: 'Reject a gesture unavailable through the active web adapter.',
        workflow: {
          entry: 'gesture',
          nodes: {
            gesture: {
              action: 'ui.pan',
              intent: 'Move the requested surface.',
              target: 'gesture-surface',
              delta: { x: 20, y: 0 },
              duration_ms: 300,
              next: 'done',
            },
            done: { action: 'end', status: 'pass' },
          },
        },
      })}\n`,
    );

    await assert.rejects(
      () =>
        execFileAsync(process.execPath, [
          path.join(repoRoot, 'apps/command-center/scripts/agentic/run-recipe.mjs'),
          recipePath,
          '--project-root',
          root,
          '--artifacts-dir',
          path.join(root, 'artifacts'),
          '--action-manifest',
          manifestPath,
          '--cdp-port',
          '1',
          '--json',
        ]),
      /Adapter web does not support recipe action ui\.pan\. Supporting adapters: android, ios\./u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Command Center HUD uses SDK ancestry and leaves unknown totals open', () => {
  const flow = {
    version: 1,
    recipeRunId: 'execution-1',
    rootId: '$root',
    activeId: 'repeat/child',
    ancestry: {
      parentId: 'repeat',
      depth: 2,
      breadcrumbs: [
        { id: '$root', label: 'Recipe' },
        { id: 'repeat', label: 'Repeat checkout' },
        { id: 'repeat/child', label: 'Open Review' },
      ],
    },
    progress: { current: 4, completed: 3, total: null, remaining: null, qualification: 'unknown' },
  };
  const legacy = { progress: { current: 1, total: 20 }, detail: 'Hidden details' };
  assert.equal(commandCenterHudNode(legacy), legacy);
  const node = { ...legacy, recipe_flow: flow, node_id: flow.activeId };
  const shown = commandCenterHudNode(node);
  assert.equal(shown.recipe_flow, flow);
  assert.equal(shown.node_id, 'repeat/child');
  assert.deepEqual(shown.progress, flow.progress);
  assert.equal(shown.detail, 'Recipe › Repeat checkout › Open Review');
  assert.equal(shown.display.showDetail, true);

  const failed = commandCenterHudNode({
    ...node,
    intent: 'Open Review',
    status: 'fail',
    error: 'Review failed',
  });
  assert.equal(failed.intent, 'Open Review · Recipe › Repeat checkout › Open Review');
  assert.equal(failed.error, 'Review failed');

  const completion = commandCenterHudNode({
    ...node,
    progress: { complete: true },
    recipe_flow: {
      ...flow,
      activeId: null,
      ancestry: null,
      progress: { current: 11, completed: 11, total: 11, remaining: 0, qualification: 'exact' },
    },
  });
  assert.equal(completion.progress.complete, true);
  assert.equal(completion.progress.total, 11);
  assert.equal(completion.detail, legacy.detail);
  assert.equal(completion.display, undefined);
});

// A tab as ui/src/gateway-client.ts behaves: it reads its credential on load only, ignores it
// while the signed-out flag is set, and connects when the gateway accepts it.
const PROFILE = { url: 'ws://127.0.0.1:8801', credential: { token: 'tok"\\1' } };
const KEYS = {
  token: 'farmslot.gateway.token',
  recipe: 'farmslot.recipe.gatewayToken',
  signedOut: 'farmslot.gateway.signed-out',
  candidates: 'farmslot.gateway.candidates',
};
function recipeTab({ stored = {}, gatewayUrl = 'ws://localhost:5801/ws', reloads = true } = {}) {
  const storage = new Map(Object.entries(stored));
  const tab = { storage, loads: 0, app: undefined, sentTo: [] };
  const load = () => {
    tab.loads += 1;
    const token = storage.has(KEYS.signedOut) ? undefined : storage.get(KEYS.token);
    if (token) tab.sentTo.push(gatewayUrl);
    tab.app = {
      gatewayUrl,
      connection: token === PROFILE.credential.token ? 'connected' : 'auth_required',
    };
  };
  load();
  const context = vm.createContext({
    URL,
    setTimeout,
    document: { querySelector: () => tab.app },
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
  });
  let loaded;
  tab.page = {
    evaluate: async (expression) => vm.runInContext(expression, context),
    session: {
      on: (_event, listener) => {
        loaded = listener;
        return () => {};
      },
      call: async () => {
        if (!reloads) return;
        load();
        loaded();
      },
    },
  };
  tab.signIn = (gateway = PROFILE) =>
    signInRecipePage(tab.page, gateway, 'http://localhost:5801', 200);
  return tab;
}

test('the recipe browser signs in from a fresh tab, a stale token and an earlier sign-out', async () => {
  for (const stored of [
    {},
    { [KEYS.token]: 'stale' },
    { [KEYS.signedOut]: 'true' },
    { [KEYS.signedOut]: 'true', [KEYS.token]: PROFILE.credential.token },
  ]) {
    const tab = recipeTab({ stored });
    await tab.signIn();
    assert.equal(tab.app.connection, 'connected', JSON.stringify(stored));
    assert.equal(tab.loads, 2);
    await tab.signIn();
    assert.equal(tab.loads, 2, 'a signed-in tab is not reloaded');
  }
});

test('a token goes only to the gateway its profile names', async () => {
  for (const gatewayUrl of [
    'ws://127.0.0.1:8801/ws',
    'ws://localhost:8801/ws',
    'ws://localhost:5801/ws',
  ]) {
    const tab = recipeTab({ gatewayUrl });
    await tab.signIn();
    assert.deepEqual(tab.sentTo, [gatewayUrl]);
  }
  const other = 'wss://elsewhere.example/ws';
  for (const options of [
    { gatewayUrl: other },
    { stored: { [KEYS.candidates]: JSON.stringify(['ws://127.0.0.1:8801/ws', other]) } },
  ]) {
    const tab = recipeTab(options);
    await assert.rejects(tab.signIn(), /set to gateway wss:\/\/elsewhere\.example\/ws/u);
    assert.equal(tab.storage.has(KEYS.token), false);
    assert.equal(tab.loads, 1);
    assert.deepEqual(tab.sentTo, []);
  }
});

test('a sign-in that does not complete fails instead of leaving a stale page', async () => {
  await assert.rejects(recipeTab({ reloads: false }).signIn(), /did not reload/u);
  await assert.rejects(
    recipeTab().signIn({ ...PROFILE, credential: { token: 'refused' } }),
    /did not sign in to its gateway \(auth_required\)/u,
  );
});

test('a run without a token undoes only the sign-in an earlier run made', async () => {
  const tab = recipeTab();
  await tab.signIn();
  await tab.signIn(null);
  assert.deepEqual([tab.storage.size, tab.loads], [0, 3]);
  await tab.signIn(null);
  assert.equal(tab.loads, 3);

  const signedOut = recipeTab({
    stored: { [KEYS.recipe]: PROFILE.credential.token, [KEYS.signedOut]: 'true' },
  });
  await signedOut.signIn(null);
  assert.equal(signedOut.storage.size, 0);

  const own = recipeTab({ stored: { [KEYS.recipe]: 'old', [KEYS.token]: 'own' } });
  await own.signIn(null);
  assert.deepEqual([own.storage.get(KEYS.token), own.loads], ['own', 1]);
});
