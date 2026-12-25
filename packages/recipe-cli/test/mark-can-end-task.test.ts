import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { handleChecklist, markCanEndTask } from '../src/harness/index.js';

test('only a mark that cannot end the task may reuse a content check', (t) => {
  const taskDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-can-end-'));
  t.after(() => fs.rmSync(taskDir, { recursive: true, force: true }));
  const canEnd = (...argv: string[]) => markCanEndTask(['mark', taskDir, ...argv]);
  assert.equal(canEnd('1'), true, 'no checklist to decide from');

  fs.writeFileSync(path.join(taskDir, 'CHECKLIST.md'), '- [ ] one\n- [ ] two\n- [ ] three\n');
  fs.writeFileSync(path.join(taskDir, 'other.md'), '- [ ] one\n');
  for (const argv of [
    ['start'],
    ['wait', '--who', 'operator', '--reason', 'text'],
    ['resume'],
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

  // A mark on an ended run can restate a claim its signal records.
  const signalAs = (text: string) => fs.writeFileSync(path.join(taskDir, 'SIGNAL.json'), text);
  for (const [text, expected] of [
    ['{"status":"running"}', false],
    ['{"status":"blo', false],
    ['{"status":"blocked"}', true],
    ['{"status":"complete"}', true],
  ] as const) {
    signalAs(text);
    for (const argv of [['1'], ['start'], ['wait'], ['resume'], ['sub', 'unit', '1']])
      assert.equal(canEnd(...argv), expected, `${argv.join(' ')} on ${text}`);
  }
});

const ending = {
  complete: ['complete', '--mark-last', '--skip-learnings'],
  'complete in capitals': ['COMPLETE', '--mark-last', '--skip-learnings'],
  'no-change': ['no-change', '--reason', 'checked', '--mark-last', '--skip-learnings'],
  blocked: ['blocked', '--reason', 'waiting'],
  'a blocked child': ['sub', 'unit', 'blocked', '--reason', 'waiting'],
  'a completed child': ['sub', 'unit', 'complete', '--mark-last'],
  'the completion row': ['2'],
};
for (const [name, args] of Object.entries(ending))
  test(`a reused content check cannot end the task: ${name}`, async (t) => {
    const taskDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-reused-'));
    t.after(() => fs.rmSync(taskDir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(taskDir, 'artifacts'));
    fs.writeFileSync(path.join(taskDir, 'artifacts/report.md'), 'Done.\n');
    fs.writeFileSync(path.join(taskDir, 'artifacts/no-change-report.md'), 'None needed.\n');
    fs.writeFileSync(
      path.join(taskDir, 'CHECKLIST.md'),
      '- [ ] one\n- [ ] Finish with `./mark complete --mark-last --skip-learnings`\n',
    );
    const child = args[0] === 'sub';
    const step = (...rest: string[]) => handleChecklist(['mark', taskDir, ...rest]);
    assert.equal(await step('start'), 0);
    if (child)
      assert.equal(
        await step('sub', 'start', 'unit', '--step', '1', '--from', 'inline:- [ ] only'),
        0,
      );
    else assert.equal(await step('1'), 0);
    const files = () =>
      fs
        .readdirSync(taskDir, { recursive: true, encoding: 'utf8' })
        .sort()
        .map((file) => path.join(taskDir, file))
        .map((file) => [file, fs.statSync(file).isFile() && fs.readFileSync(file, 'utf8')]);
    const before = files();
    let hooks = 0;
    const options = { beforeComplete: () => void (hooks += 1) };
    assert.equal(await handleChecklist(['mark', taskDir, ...args], options, true), 1);
    assert.deepEqual(files(), before);
    assert.equal(hooks, 0);
    // The refusal is about the check alone: the same command passes with a full one.
    assert.equal(await handleChecklist(['mark', taskDir, ...args], options, false), 0);
    assert.notDeepEqual(files(), before);
  });
