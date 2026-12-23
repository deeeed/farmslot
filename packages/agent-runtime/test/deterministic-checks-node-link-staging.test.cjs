const {
  test,
  fs,
  os,
  path,
  git,
  commit,
  initGitFixture,
  deterministicChecks,
  assert,
} = require('./deterministic-checks.test-support.cjs');

const CHECKLIST = 'CHECKLIST.md';

function checkout(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-link-staging-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initGitFixture(root);
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  };
  write('.gitignore', '.task/\n');
  write('app.js', 'export const value = 1;\n');
  const base = commit(root, 'base');
  write(`.task/proof/${CHECKLIST}`, '- [ ] CI [DETERMINISTIC: ci.local_check]\n');
  const check = { checklist: CHECKLIST, stepNumber: 1, reference: 'ci.local_check' };
  write(
    '.task/proof/inputs/worker-terminal-contract.json',
    JSON.stringify({ deterministicChecks: [{ ...check, command: 'true' }] }),
  );
  const dir = path.join(root, '.task/proof');
  const evaluate = (options) => deterministicChecks.evaluate(dir, CHECKLIST, options);
  return { root, dir, base, write, evaluate, status: () => evaluate().checks[0].status };
}

test('an untracked node-link transfer keeps a passed CI receipt current; source does not', (t) => {
  const { root, dir, write, evaluate, status } = checkout(t);
  assert.equal(deterministicChecks.execute(dir, CHECKLIST, 1), true);
  const { inputHash } = evaluate().checks[0];
  write('.node-link-staging/transfer/payload', 'one');
  assert.match(git(root, ['status', '--porcelain']), /node-link-staging/);
  assert.equal(status(), 'passed');
  assert.equal(evaluate().checks[0].inputHash, inputHash);

  for (const name of ['new-source.js', '.node-link-staging-notes.js', 'src/.node-link-staging/a']) {
    write(name, 'export {};\n');
    assert.equal(status(), 'stale', name);
    fs.rmSync(path.join(root, name));
    assert.equal(status(), 'passed', name);
  }
  // Tracked content is publishable wherever it lives.
  git(root, ['add', '-f', '.node-link-staging/transfer/payload']);
  assert.equal(status(), 'stale');
});

test('an untracked node-link transfer keeps the no-change CI waiver; source does not', (t) => {
  const { root, base, write, evaluate } = checkout(t);
  const waiver = { noChange: true, baseSha: base };
  write('.node-link-staging/transfer/payload', 'one');
  assert.deepEqual(evaluate(waiver).issues, []);
  write('new-source.js', 'export {};\n');
  assert.throws(() => evaluate(waiver), /without uncommitted source changes/);
  fs.rmSync(path.join(root, 'new-source.js'));
  git(root, ['add', '-f', '.node-link-staging/transfer/payload']);
  assert.throws(() => evaluate(waiver), /without uncommitted source changes/);
});
