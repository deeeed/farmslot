import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { RecipeFlowUpdate } from '@farmslot/protocol';

import { recordCommandStage, withCommandJournal } from '../src/harness/command-journal.js';
import { renderFlowProgress, renderTaskView } from '../src/harness/commands/status-watch.js';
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
    activeId: 'perps.smoke/submit-order',
    ancestry: {
      parentId: 'root',
      depth: 1,
      breadcrumbs: [
        { id: 'root', label: 'perps.smoke-journey' },
        { id: 'smoke', label: 'perps.smoke' },
        { id: 'smoke/submit-order', label: 'Submit the order' },
      ],
    },
    progress: { current: 4, completed: 3, total: 15, remaining: 12, qualification: 'exact' },
  };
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
      const view = collectTaskView(target, undefined, Date.now());
      rendered = stripAnsi(
        renderTaskView(view, 'status --watch', false, undefined, flow).join('\n'),
      );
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
