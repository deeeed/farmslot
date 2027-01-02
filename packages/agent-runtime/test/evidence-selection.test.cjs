const {
  assert,
  fs,
  path,
  spawnSync,
  test,
  commit,
  fixture,
  git,
  mark,
} = require('./deterministic-checks.test-support.cjs');
const proofArtifacts = require('../scripts/proof-artifacts.cjs');

const check = path.resolve(__dirname, '../scripts/check-task-artifact-contract.mjs');
const run = (dir, ...args) =>
  spawnSync(process.execPath, [mark, dir, ...args], { cwd: dir, encoding: 'utf8' });

const write = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};

/** A task whose selected run is `recipe-runs/second`, recorded at the checkout's commit. */
function proven(t, rows, startedAt = new Date(Date.now() - 60_000)) {
  const { root, dir } = fixture(t);
  fs.writeFileSync(path.join(root, '.gitignore'), '.task/\n');
  // The selected run covers what was there before it started.
  const before = new Date(startedAt.getTime() - 60_000);
  for (const file of ['.gitignore', 'app.js']) fs.utimesSync(path.join(root, file), before, before);
  const sourceCommit = commit(root, 'fixture');
  write(dir, 'CHECKLIST.md', `${rows.join('\n')}\n`);
  write(
    dir,
    'inputs/worker-terminal-contract.json',
    JSON.stringify({
      schemaVersion: 1,
      flowType: 'dev',
      commands: { complete: { artifacts: [] } },
      whenPresent: [],
      proofArtifacts: proofArtifacts.declarations(rows.join('\n'), 'CHECKLIST.md'),
    }),
  );
  for (const id of ['first', 'second']) {
    const attempt = path.join(dir, 'artifacts/recipe-runs', id);
    write(
      attempt,
      'summary.json',
      JSON.stringify({
        sourceCommit,
        sourceRoot: path.relative(attempt, root),
        startedAt: startedAt.toISOString(),
      }),
    );
    write(attempt, 'shots/after.png', 'png');
  }
  write(
    dir,
    'artifacts/latest-valid-recipe-run.json',
    JSON.stringify({
      version: 1,
      relativeArtifactRoot: 'recipe-runs/second',
      updatedAt: startedAt.toISOString(),
    }),
  );
  assert.equal(run(dir, 'start').status, 0);
  return { root, dir };
}

const RERUN = ['- [ ] Rerun proof or record no-rerun'];

test('the rerun step is refused while newer source has no rerun and no decision', (t) => {
  const { root, dir } = proven(t, RERUN);
  fs.writeFileSync(path.join(root, 'app.js'), 'export const value = 2;\n');
  const refused = run(dir, '1');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /app\.js changed \S+, after the selected run recipe-runs\/second/);
  assert.match(refused.stderr, /artifacts\/no-rerun\.md records no decision/);

  // A note without a decision is not one, and a decision older than the edit does not cover it.
  const note = path.join(dir, 'artifacts/no-rerun.md');
  fs.writeFileSync(note, 'The change is small.\n');
  assert.equal(run(dir, '1').status, 1);
  fs.writeFileSync(note, 'Decision: no-rerun\nReason: comment-only change.\n');
  const old = new Date(Date.now() - 30_000);
  fs.utimesSync(note, old, old);
  assert.match(run(dir, '1').stderr, /was written before that change/);

  fs.utimesSync(note, new Date(), new Date());
  const marked = run(dir, '1');
  assert.equal(marked.status, 0, marked.stderr);
});

test('a commit after the selected run asks for a rerun, and unchanged source does not', (t) => {
  const { root, dir } = proven(t, RERUN);
  git(
    root,
    ['commit', '--allow-empty', '--no-gpg-sign', '-qm', 'later'].flatMap((arg, index) =>
      index ? [arg] : ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', arg],
    ),
  );
  assert.match(run(dir, '1').stderr, /HEAD is [0-9a-f]{12}, but the selected run/);
  git(root, ['reset', '-q', '--soft', 'HEAD~1']);
  assert.equal(run(dir, '1').status, 0);
});

test('a decision does not cover a file deleted after it', (t) => {
  for (const committed of [false, true]) {
    const { root, dir } = proven(t, RERUN);
    const note = path.join(dir, 'artifacts/no-rerun.md');
    fs.writeFileSync(note, 'Decision: no-rerun\nReason: nothing changed.\n');
    const old = new Date(Date.now() - 30_000);
    fs.utimesSync(note, old, old);
    fs.rmSync(path.join(root, 'app.js'));
    if (committed) commit(root, 'delete the file');
    assert.match(run(dir, '1').stderr, /app\.js was deleted \S+, after the selected run/);
    fs.utimesSync(note, new Date(), new Date());
    assert.equal(run(dir, '1').status, 0);
  }
});

test('a later mark warns about proof edited after its step was marked', (t) => {
  const { dir } = proven(t, [
    '- [ ] Write the approach [PROOF: artifacts/approach.md]',
    '- [ ] Implement',
    '- [ ] Validate',
  ]);
  const approach = path.join(dir, 'artifacts/approach.md');
  fs.writeFileSync(approach, 'Plan\n');
  assert.equal(run(dir, '1').status, 0);
  assert.doesNotMatch(run(dir, '2').stderr, /warning/);
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(approach, later, later);
  const warned = run(dir, '3');
  assert.equal(warned.status, 0);
  assert.match(
    warned.stderr,
    /warning: CHECKLIST\.md step 1: its declared proof artifacts\/approach\.md was written .*\/mark 1\)/,
  );
});

test('completion refuses evidence of another run than the selected one', (t) => {
  const { dir } = proven(t, ['- [x] Done']);
  const manifest = (value, at = 'artifacts') =>
    write(dir, `${at}/evidence-manifest.json`, JSON.stringify(value));
  const issues = (flowType = 'dev') => {
    const contract = path.join(dir, 'inputs/worker-terminal-contract.json');
    const value = { ...JSON.parse(fs.readFileSync(contract, 'utf8')), flowType };
    fs.writeFileSync(contract, JSON.stringify(value));
    const result = spawnSync(
      process.execPath,
      [check, dir, '--terminal', 'complete', '--contract', contract],
      { cwd: dir, encoding: 'utf8' },
    );
    return result.stderr.split('\n').filter((line) => line.includes('outside the selected run'));
  };
  const other = 'recipe-runs/first/shots/after.png';
  const selected = 'recipe-runs/second/shots/after.png';
  write(dir, 'artifacts/frames/cut.png', 'png');
  manifest({
    before_after_pairs: [{ label: 'pair', before: other, after: selected }],
    standalone: [{ label: 'frame', file: 'frames/cut.png' }],
  });
  assert.deepEqual(issues(), []);

  manifest({
    before_after_pairs: [{ label: 'pair', before: other, after: other }],
    standalone: [{ label: 'shot', file: `artifacts/${other}` }],
  });
  const found = issues();
  assert.equal(found.length, 2, found.join('\n'));
  assert.match(found[0], /before_after_pairs\[0\]\.after points at artifacts\/recipe-runs\/first/);
  assert.match(found[1], /standalone\[0\]\.file/);
  assert.deepEqual(issues('qa'), [], 'QA evidence spans runs by design');

  write(dir, 'artifacts/no-rerun.md', 'Decision: no-rerun\nReason: recipe-runs/first shows it.\n');
  assert.deepEqual(issues(), []);

  // The task's own manifest is read even where the selected run brings one.
  fs.rmSync(path.join(dir, 'artifacts/no-rerun.md'));
  manifest(
    { standalone: [{ label: 'shot', file: 'shots/after.png' }] },
    'artifacts/recipe-runs/second',
  );
  assert.equal(issues().length, 2);

  // Attempts nested under one directory are still different attempts.
  for (const id of ['one', 'two']) {
    write(dir, `artifacts/recipe-runs/attempts/${id}/summary.json`, '{}');
    write(dir, `artifacts/recipe-runs/attempts/${id}/shots/after.png`, 'png');
  }
  write(
    dir,
    'artifacts/latest-valid-recipe-run.json',
    JSON.stringify({ version: 1, relativeArtifactRoot: 'recipe-runs/attempts/two' }),
  );
  manifest({
    standalone: ['one', 'two'].map((id) => ({
      label: id,
      file: `recipe-runs/attempts/${id}/shots/after.png`,
    })),
  });
  const note = (reason) =>
    write(dir, 'artifacts/no-rerun.md', `Decision: no-rerun\nReason: ${reason}\n`);
  note('see recipe-runs/attempts.');
  assert.match(
    issues().join('\n'),
    /standalone\[0\]\.file [^\n]* name recipe-runs\/attempts\/one /,
  );
  note('see recipe-runs/attempts/one/summary.json.');
  assert.deepEqual(issues(), []);
});
