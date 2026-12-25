const assert = require('node:assert/strict');
const {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const { CHECKLIST_TARGET_MANIFEST } = require('../scripts/checklist-target.cjs');

const helper = path.join(__dirname, '..', 'scripts', 'mark-checklist-step.cjs');

/**
 * A review-fix round. `finalRow(mark)` writes its last row from the task's mark
 * path; by default the row tells the worker to run `mark complete --mark-last`.
 */
function fixRound(
  t,
  {
    finalRow = (mark) => ['- [ ] 2. Complete the task', `  \`${mark} complete --mark-last\`.`],
    report = true,
  } = {},
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'farmslot-mark-completion-row-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    path.join(dir, CHECKLIST_TARGET_MANIFEST),
    `${JSON.stringify({ checklist: 'REVIEW-FIX.md', signal: 'REVIEW-FIX-SIGNAL.json' })}\n`,
  );
  writeFileSync(
    path.join(dir, 'REVIEW-FIX.md'),
    [
      '# Review fix',
      '',
      '- [ ] 1. Fix each reported issue',
      '  Fix the issues.',
      ...finalRow(path.join(dir, 'mark')),
      '',
    ].join('\n'),
  );
  mkdirSync(path.join(dir, 'artifacts'));
  writeFileSync(path.join(dir, 'artifacts', 'learnings.md'), '- Nothing relevant.\n');
  if (report) writeFileSync(path.join(dir, 'artifacts', 'report.md'), '# Report\n\nFixed.\n');
  return dir;
}

function mark(dir, ...args) {
  return spawnSync(process.execPath, [helper, dir, ...args], { encoding: 'utf8' });
}

function signal(dir) {
  return JSON.parse(readFileSync(path.join(dir, 'REVIEW-FIX-SIGNAL.json'), 'utf8'));
}

function checklist(dir) {
  return readFileSync(path.join(dir, 'REVIEW-FIX.md'), 'utf8');
}

test('marking the completion row completes the signal, as complete --mark-last does', (t) => {
  const dir = fixRound(t);
  let result = mark(dir, '1');
  assert.equal(result.status, 0, result.stderr);
  result = mark(dir, '2');
  assert.equal(result.status, 0, result.stderr);
  assert.match(checklist(dir), /- \[x\] 2\. Complete the task/);
  const after = signal(dir);
  assert.equal(after.status, 'complete');
  assert.equal(after.outcome, 'success');
  assert.equal(after.step, '2. Complete the task');
});

test('re-marking a ticked completion row on a running signal completes it', (t) => {
  // Run ee26591f fix round 2: every box ticked, the signal still running.
  const dir = fixRound(t);
  writeFileSync(path.join(dir, 'REVIEW-FIX.md'), checklist(dir).replaceAll('- [ ]', '- [x]'));
  writeFileSync(
    path.join(dir, 'REVIEW-FIX-SIGNAL.json'),
    `${JSON.stringify({ step: '2. Complete the task', status: 'running' })}\n`,
  );
  const result = mark(dir, '2');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(signal(dir).status, 'complete');
});

test('a refused completion keeps the signal running until the row is marked again', (t) => {
  const dir = fixRound(t, { report: false });
  assert.equal(mark(dir, '1').status, 0);
  let result = mark(dir, '2');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /missing required worker report/);
  assert.equal(signal(dir).status, 'running');

  writeFileSync(path.join(dir, 'artifacts', 'report.md'), '# Report\n\nFixed.\n');
  result = mark(dir, '2');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(signal(dir).status, 'complete');
});

// The shipped templates' other completion rows: the command on the row's own
// line (worker/fix-bug.md), and the role form with --checklist/--signal after a
// blank line in a fence (worker/review-fix.md, worker/ci-fix.md).
for (const [form, finalRow] of [
  [
    'on the row line',
    (mark) => [
      `- [ ] **2. Write completion signal** — run: \`${mark} complete --mark-last\` (validates the report)`,
      '      **Do NOT `/exit`.** Stay alive and idle.',
    ],
  ],
  [
    'with --checklist and --signal',
    (mark) => [
      '- [ ] **2. Write REVIEW-FIX-SIGNAL.json:**',
      '',
      '  ```bash',
      `  ${mark} --checklist REVIEW-FIX.md --signal REVIEW-FIX-SIGNAL.json complete --mark-last`,
      '  ```',
    ],
  ],
]) {
  test(`marking a completion row that gives the command ${form} completes the signal`, (t) => {
    const dir = fixRound(t, { finalRow });
    assert.equal(mark(dir, '1').status, 0);
    const result = mark(dir, '2');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(signal(dir).status, 'complete');
  });
}

for (const [kind, finalRow] of [
  ['no completion command', () => ['- [ ] 2. Push the branch']],
  [
    'only prose about completing',
    () => ['- [ ] 2. Push the branch', '  Do not mark complete while merge conflicts remain.'],
  ],
]) {
  test(`a final row with ${kind} is only ticked`, (t) => {
    const dir = fixRound(t, { finalRow });
    assert.equal(mark(dir, '1').status, 0);
    const result = mark(dir, '2');
    assert.equal(result.status, 0, result.stderr);
    assert.match(checklist(dir), /- \[x\] 2\. Push the branch/);
    assert.equal(signal(dir).status, 'running');
  });
}

function markOnReusedCheck(dir, ...args) {
  return spawnSync(process.execPath, [helper, dir, ...args], {
    encoding: 'utf8',
    env: { ...process.env, FARMSLOT_MARK_CONTENT_CHECK_REUSED: '1' },
  });
}

const plainRow = () => ['- [ ] 2. Say goodbye'];
const needsFullCheck = {
  'the completion row': [undefined, '2'],
  'a plain last row': [plainRow, '2'],
  'a last row out of order': [plainRow, '2', { open: true }],
  'the last row of a blocked run': [plainRow, '2', { ended: true }],
  'another row of a blocked run': [plainRow, '1', { ended: true }],
  'start on a blocked run': [plainRow, 'start', { ended: true }],
  'a skipped last row': [plainRow, '2', { flags: ['--skip', 'not needed'] }],
  complete: [undefined, 'complete', { flags: ['--mark-last'] }],
  'no-change': [undefined, 'no-change', { flags: ['--reason', 'checked'] }],
  blocked: [undefined, 'blocked', { flags: ['--reason', 'waiting'] }],
};
for (const [name, [finalRow, step, { open, ended, flags = [] } = {}]] of Object.entries(
  needsFullCheck,
))
  test(`the engine refuses a reused content check, changing nothing: ${name}`, (t) => {
    const dir = fixRound(t, { finalRow });
    assert.equal(mark(dir, 'start').status, 0);
    if (!open) assert.equal(markOnReusedCheck(dir, '1').status, 0, 'any other row is marked');
    if (ended) assert.equal(mark(dir, 'blocked', '--reason', 'waiting').status, 0);
    const before = [checklist(dir), signal(dir)];
    const refused = markOnReusedCheck(dir, step, ...flags);
    assert.equal(refused.status, 1, refused.stdout);
    assert.match(
      refused.stderr,
      /Nothing was marked\. Run the same command again, with the same arguments\./,
    );
    assert.deepEqual([checklist(dir), signal(dir)], before);
  });

test('a row that becomes the last one just before it is marked is refused too', (t) => {
  const dir = fixRound(t, { finalRow: () => ['- [ ] 2. Say goodbye', '- [ ] 3. Leave'] });
  assert.equal(mark(dir, 'start').status, 0);
  assert.equal(mark(dir, '1').status, 0);
  const before = signal(dir);
  // Shorten the list between the engine's two reads of it.
  const preload = path.join(dir, 'shorten.cjs');
  writeFileSync(
    preload,
    `const fs = require('node:fs'), read = fs.readFileSync;
     let seen = 0;
     fs.readFileSync = (file, ...rest) => {
       if (process.argv[1].endsWith('mark-checklist-step.cjs') && String(file).endsWith('REVIEW-FIX.md') &&
           new Error().stack.includes('resolveTarget') && seen++ === 0)
         fs.writeFileSync(file, String(read(file)).replace('- [ ] 3. Leave\\n', ''));
       return read(file, ...rest);
     };`,
  );
  const refused = spawnSync(process.execPath, ['--require', preload, helper, dir, '2'], {
    encoding: 'utf8',
    env: { ...process.env, FARMSLOT_MARK_CONTENT_CHECK_REUSED: '1' },
  });
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /Nothing was marked/);
  assert.match(checklist(dir), /- \[ \] 2\. Say goodbye\n$/);
  assert.deepEqual(signal(dir), before);
});

test('commands that mark no row need no checklist on a reused check', (t) => {
  const dir = fixRound(t);
  assert.equal(mark(dir, 'start').status, 0);
  rmSync(path.join(dir, 'REVIEW-FIX.md'));
  for (const args of [
    ['wait', '--who', 'operator', '--reason', 'a decision'],
    ['resume'],
    ['start'],
  ]) {
    const result = markOnReusedCheck(dir, ...args);
    assert.equal(result.status, 0, `${args[0]}: ${result.stderr}`);
    assert.equal(Boolean(signal(dir).waitingForOperator), args[0] === 'wait');
  }
});

test('a claim is restated from the checklist text in which its row was not the last', (t) => {
  const dir = fixRound(t, { finalRow: plainRow });
  const list = path.join(dir, 'REVIEW-FIX.md');
  const proof = path.join(dir, 'artifacts', 'report.md');
  writeFileSync(list, checklist(dir).replace('reported issue', '$& [PROOF: artifacts/report.md]'));
  assert.equal(mark(dir, 'start').status, 0);
  assert.equal(mark(dir, '1').status, 0);
  const later = new Date(Date.now() + 60_000);
  utimesSync(proof, later, later);
  const before = checklist(dir);
  // A second reading of the list, to judge the claim, would find row 1 the last one.
  const preload = path.join(dir, 'shorten.cjs');
  writeFileSync(
    preload,
    `const fs = require('node:fs'), read = fs.readFileSync;
     fs.readFileSync = (file, ...rest) => {
       if (String(file).endsWith('REVIEW-FIX.md') && new Error().stack.includes('declaredProofArtifacts'))
         fs.writeFileSync(file, String(read(file)).replace('- [ ] 2. Say goodbye\\n', ''));
       return read(file, ...rest);
     };`,
  );
  const result = spawnSync(process.execPath, ['--require', preload, helper, dir, '1'], {
    encoding: 'utf8',
    env: { ...process.env, FARMSLOT_MARK_CONTENT_CHECK_REUSED: '1' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(checklist(dir), before);
  assert.ok(signal(dir).checklistTiming.events[0].remarkedAt);
});
