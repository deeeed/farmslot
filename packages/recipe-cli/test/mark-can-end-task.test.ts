import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { markCanEndTask } from '../src/harness/index.js';

test('only a mark that cannot end the task may reuse a content check', (t) => {
  const taskDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-can-end-'));
  t.after(() => fs.rmSync(taskDir, { recursive: true, force: true }));
  const canEnd = (...argv: string[]) => markCanEndTask(['mark', taskDir, ...argv]);
  assert.equal(canEnd('1'), true, 'no checklist to decide from');

  fs.writeFileSync(path.join(taskDir, 'CHECKLIST.md'), '- [ ] one\n- [ ] two\n- [ ] three\n');
  fs.writeFileSync(path.join(taskDir, 'other.md'), '- [ ] one\n');
  for (const argv of [
    ['start'],
    ['1'],
    ['2', '--reason', 'text'],
    ['sub', 'start', 'unit', '--step', '2'],
    ['sub', 'unit', '1'],
  ])
    assert.equal(canEnd(...argv), false, argv.join(' '));
  for (const argv of [
    ['complete', '--mark-last'],
    ['COMPLETE'],
    ['no-change'],
    ['blocked', '--reason', 'text'],
    ['sub', 'unit', 'complete'],
    ['3'],
    ['4'],
    ['--checklist', 'other.md', '1'],
    ['unknown'],
    [],
  ])
    assert.equal(canEnd(...argv), true, argv.join(' '));

  // Boxes the engine does not count are no later rows.
  fs.appendFileSync(path.join(taskDir, 'CHECKLIST.md'), '```\n- [ ] an example\n```\n');
  assert.equal(canEnd('3'), true);
});
