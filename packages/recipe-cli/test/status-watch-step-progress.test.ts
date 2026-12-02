import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { isRecipeFlowUpdate, type RecipeFlowUpdate } from '@farmslot/protocol';
import { RECIPE_PENDING_FLOW_FILE } from '@farmslot/recipe-runner';
import { readOperationRunDir } from '@farmslot/recipe-runner/runtime/operation';

import {
  recordCommandRunDir,
  recordCommandStage,
  withCommandJournal,
} from '../src/harness/command-journal.js';
import {
  evidencePageTemplate,
  liveRecipeFlowFor,
  readLiveRecipeFlow,
  renderFlowProgress,
  renderTaskView,
} from '../src/harness/commands/status-watch.js';
import { configureHarnessHost, harnessHost } from '../src/harness/host.js';
import { stripAnsi } from '../src/harness/index.js';
import { collectTaskView } from '../src/harness/task-view.js';

test('status --watch shows flow progress and the steps that just finished', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-02T10:00:00.000Z') });
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'status-watch-progress-'));
  const previous = harnessHost();
  t.after(() => {
    configureHarnessHost(previous);
    fs.rmSync(target, { recursive: true, force: true });
  });
  configureHarnessHost({ ...previous, journaledCommands: ['run'] });

  // The runner's pending flow: position over the whole expanded flow, nested recipe included.
  const flow: RecipeFlowUpdate = {
    version: 1,
    recipeRunId: 'run-1',
    rootId: 'root',
    activeId: 'smoke/submit-order',
    ancestry: {
      parentId: 'smoke',
      depth: 2,
      breadcrumbs: [
        { id: 'root', label: 'perps.smoke-journey' },
        { id: 'smoke', label: 'perps.smoke' },
        { id: 'smoke/submit-order', label: 'Submit the order' },
      ],
    },
    progress: { current: 4, completed: 3, total: 15, remaining: 12, qualification: 'exact' },
  };
  assert.ok(isRecipeFlowUpdate(flow), 'the fixture is a flow update the runner could write');
  // The run's own folder, plus a newer stale folder an interrupted run left a flow in.
  const runDir = path.join(target, 'temp/recipe/runs/20261202100000000-1');
  const staleDir = path.join(target, 'temp/recipe/runs/20261202110000000-2');
  for (const dir of [runDir, staleDir]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(runDir, RECIPE_PENDING_FLOW_FILE), JSON.stringify(flow));
  fs.writeFileSync(
    path.join(staleDir, RECIPE_PENDING_FLOW_FILE),
    JSON.stringify({ ...flow, recipeRunId: 'stale' }),
  );
  let rendered = '';
  let legacyRendered = '';
  await withCommandJournal(
    'run',
    ['run', 'perps.smoke'],
    async () => {
      for (const stage of [
        'open-home: ui.navigate',
        'open-market: ui.press',
        'size-order: ui.set_input',
        'submit-order: ui.press',
      ]) {
        recordCommandStage(stage);
        t.mock.timers.tick(2_000);
      }
      recordCommandRunDir(runDir);
      const view = collectTaskView(target, undefined, Date.now());
      const run = view.operations[0];
      assert.equal(readOperationRunDir(run), runDir);
      // The runner rewrites its flow while the operation runs; the leftover in staleDir predates it.
      const started = Date.parse(run.startedAt) / 1000;
      fs.utimesSync(path.join(runDir, RECIPE_PENDING_FLOW_FILE), started + 1, started + 1);
      fs.utimesSync(path.join(staleDir, RECIPE_PENDING_FLOW_FILE), started - 60, started - 60);
      const render = (operations: typeof view.operations) =>
        stripAnsi(
          renderTaskView(
            { ...view, operations },
            'status --watch',
            false,
            undefined,
            liveRecipeFlowFor,
          ).join('\n'),
        );
      rendered = render(view.operations);
      // A second run still in preflight, bound to a folder holding an older attempt's flow, takes neither line.
      const later = new Date(Date.parse(run.startedAt) + 1_000).toISOString();
      const second = { ...run, id: 'second', startedAt: later, runDir: staleDir };
      assert.equal(liveRecipeFlowFor(second), undefined);
      assert.match(render([run, second]), /▶ run · \[█{4}░{16}\] 4\/15 · smoke › submit-order/u);
      // An unrelated live call is the highlighted line and gets no run's progress.
      const call = { ...run, id: 'call', command: 'call', stage: 'app.status', runDir: undefined };
      assert.doesNotMatch(render([call, run]), /\d+\/15|step \d/u);
      // A call nested in the run shows that run's position.
      assert.match(render([run, { ...call, parentId: run.id }]), /▶ call · \[█{4}░{16}\] 4\/15/u);
      // A record written before progress existed: same operation without the new fields.
      const legacy = {
        ...view,
        operations: view.operations.map((operation) => ({
          ...operation,
          stageCount: undefined,
          recentStages: undefined,
        })),
      };
      legacyRendered = stripAnsi(renderTaskView(legacy, 'status --watch').join('\n'));
      return 0;
    },
    { target },
  );

  // The live line carries the flow position and nesting; the three finished steps sit above it.
  assert.match(rendered, /▶ run · \[█{4}░{16}\] 4\/15 · smoke › submit-order: ui\.press/u);
  const finished = rendered.split('\n').filter((line) => line.trim().startsWith('· '));
  assert.deepEqual(
    finished.map((line) => line.trim().replace(/ · .*$/u, '')),
    ['· open-home: ui.navigate', '· open-market: ui.press', '· size-order: ui.set_input'],
  );

  // An invalid or missing flow file is no flow, not a crash.
  fs.writeFileSync(path.join(runDir, RECIPE_PENDING_FLOW_FILE), '{"version":1}');
  assert.equal(readLiveRecipeFlow(runDir), undefined);
  assert.equal(readLiveRecipeFlow(path.join(target, 'missing')), undefined);

  // A branching flow has no exact total: the position, never an invented denominator.
  const branching = stripAnsi(
    renderFlowProgress({
      ...flow,
      progress: {
        current: 7,
        completed: 6,
        total: null,
        remaining: null,
        qualification: 'unknown',
      },
    }),
  );
  assert.equal(branching, 'step 7 · 6 done · smoke › ');

  // Without a live flow or progress fields the line renders as before.
  assert.match(legacyRendered, /▶ run · submit-order: ui\.press · /u);
  assert.doesNotMatch(legacyRendered, /\] \d+\/\d+|step \d|· open-home/u);
});

test('status --watch v serves the host evidence page when the project declares none', async (t) => {
  const previous = harnessHost();
  t.after(() => configureHarnessHost(previous));
  const seen: string[] = [];
  const template = { styles: '.host-page {}' };
  configureHarnessHost({
    ...previous,
    evidenceTemplate: (dir) => {
      seen.push(dir);
      return template;
    },
  });
  assert.equal(await evidencePageTemplate('/w/core/temp/recipe/runs'), template);
  assert.deepEqual(seen, ['/w/core/temp/recipe/runs']);
  configureHarnessHost(previous);
  assert.equal(await evidencePageTemplate('/w/core/temp/recipe/runs'), undefined);
});
