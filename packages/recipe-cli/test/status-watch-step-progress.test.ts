import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { recordCommandStage, withCommandJournal } from '../src/harness/command-journal.js';
import { renderTaskView } from '../src/harness/commands/status-watch.js';
import { configureHarnessHost, harnessHost } from '../src/harness/host.js';
import { stripAnsi } from '../src/harness/index.js';
import { collectTaskView } from '../src/harness/task-view.js';

test('status --watch shows the step number and the steps that just finished', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-02T10:00:00.000Z') });
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'status-watch-progress-'));
  const previous = harnessHost();
  t.after(() => {
    configureHarnessHost(previous);
    fs.rmSync(target, { recursive: true, force: true });
  });
  configureHarnessHost({ ...previous, journaledCommands: ['run'] });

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
      rendered = stripAnsi(renderTaskView(view, 'status --watch').join('\n'));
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

  // The live line carries the step number; the three finished steps sit above it, oldest first.
  assert.match(rendered, /▶ run · step 4 · submit-order: ui\.press/u);
  const finished = rendered.split('\n').filter((line) => line.trim().startsWith('· '));
  assert.deepEqual(
    finished.map((line) => line.trim().replace(/ · .*$/u, '')),
    ['· open-home: ui.navigate', '· open-market: ui.press', '· size-order: ui.set_input'],
  );

  // Older records keep their old line: no step number, no step age, no finished list.
  assert.match(legacyRendered, /▶ run · submit-order: ui\.press · /u);
  assert.doesNotMatch(legacyRendered, /step \d|· open-home/u);
});
