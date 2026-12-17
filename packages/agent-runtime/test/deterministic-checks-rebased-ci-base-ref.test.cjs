const {
  test,
  fs,
  os,
  path,
  git,
  commit,
  initGitFixture,
  spawnSync,
  deterministicChecks,
  assert,
} = require('./deterministic-checks.test-support.cjs');

const PROBE = 'printf "base=%s\\n" "${FARMSLOT_CI_BASE_REF-unset}"';

/** A real branch whose fix-time HEAD a later rebase onto an advanced main rewrites. */
function rebasedBranch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rebased-ci-base-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initGitFixture(root);
  fs.writeFileSync(path.join(root, '.gitignore'), '.task/\n');
  fs.writeFileSync(path.join(root, 'app.js'), 'export const value = 1;\n');
  commit(root, 'base');
  git(root, ['checkout', '-qb', 'feature']);
  fs.writeFileSync(path.join(root, 'feature.js'), 'export const feature = 1;\n');
  const fixBase = commit(root, 'feature');
  git(root, ['checkout', '-q', 'main']);
  fs.writeFileSync(path.join(root, 'upstream.js'), 'export const upstream = 1;\n');
  commit(root, 'upstream');
  git(root, ['checkout', '-q', 'feature']);
  return { root, fixBase };
}

function rebase(root) {
  git(root, [
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=f@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'rebase',
    '-q',
    'main',
  ]);
}

function freeze(root, checklist, ref) {
  const dir = path.join(root, '.task', 'proof');
  fs.mkdirSync(path.join(dir, 'inputs'), { recursive: true });
  fs.writeFileSync(path.join(dir, checklist), '- [ ] CI [DETERMINISTIC: ci.local_check]\n');
  const input = checklist === 'CHECKLIST.md' ? 'json' : `${checklist.replace(/\.md$/, '')}.json`;
  const command = `export FARMSLOT_CI_BASE_REF='${ref}'\n${PROBE}`;
  fs.writeFileSync(
    path.join(dir, 'inputs', `worker-terminal-contract.${input}`),
    JSON.stringify({
      deterministicChecks: [{ checklist, stepNumber: 1, reference: 'ci.local_check', command }],
    }),
  );
  return { dir, command };
}

function receipt(dir, checklist) {
  const file = path.join(dir, 'artifacts/deterministic-checks', checklist, '1.json');
  const recorded = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { recorded, log: fs.readFileSync(path.join(dir, recorded.logPath), 'utf8') };
}

function withInheritedBaseRef(t) {
  const previous = process.env.FARMSLOT_CI_BASE_REF;
  process.env.FARMSLOT_CI_BASE_REF = 'inherited';
  t.after(() => {
    if (previous === undefined) delete process.env.FARMSLOT_CI_BASE_REF;
    else process.env.FARMSLOT_CI_BASE_REF = previous;
  });
}

test('a role-fix base ref that is still an ancestor of HEAD is exported verbatim', (t) => {
  const { root, fixBase } = rebasedBranch(t);
  const { dir, command } = freeze(root, 'REVIEW-FIX.md', fixBase);
  assert.equal(deterministicChecks.execute(dir, 'REVIEW-FIX.md', 1), true);
  const { recorded, log } = receipt(dir, 'REVIEW-FIX.md');
  assert.equal(log, `base=${fixBase}\n`);
  assert.equal(recorded.command, command);
  assert.equal(recorded.orphanedBaseRefBypassed, undefined);
});

for (const checklist of ['REVIEW-FIX.md', 'CI-FIX.md']) {
  test(`${checklist} runs unscoped once a rebase orphans its frozen base ref`, (t) => {
    withInheritedBaseRef(t);
    const { root, fixBase } = rebasedBranch(t);
    rebase(root);
    const { dir, command } = freeze(root, checklist, fixBase);
    const ancestry = spawnSync('git', ['merge-base', '--is-ancestor', fixBase, 'HEAD'], {
      cwd: root,
    });
    assert.equal(ancestry.status, 1);
    assert.equal(deterministicChecks.execute(dir, checklist, 1), true);
    const { recorded, log } = receipt(dir, checklist);
    assert.match(log, new RegExp(`FARMSLOT_CI_BASE_REF=${fixBase} is no longer an ancestor`));
    assert.match(log, /\nbase=unset\n$/);
    assert.equal(recorded.command, command);
    assert.equal(recorded.orphanedBaseRefBypassed, fixBase);
    assert.deepEqual(deterministicChecks.evaluate(dir, checklist).issues, []);
  });
}

test('a role-fix base ref whose object no longer exists runs unscoped', (t) => {
  const { root } = rebasedBranch(t);
  const missing = 'b'.repeat(40);
  const { dir } = freeze(root, 'CI-FIX.md', missing);
  assert.equal(deterministicChecks.execute(dir, 'CI-FIX.md', 1), true);
  assert.equal(receipt(dir, 'CI-FIX.md').recorded.orphanedBaseRefBypassed, missing);
  assert.match(receipt(dir, 'CI-FIX.md').log, /\nbase=unset\n$/);
});

test('the primary checklist never bypasses its pinned base ref', (t) => {
  const { root, fixBase } = rebasedBranch(t);
  rebase(root);
  const { dir } = freeze(root, 'CHECKLIST.md', fixBase);
  assert.equal(deterministicChecks.execute(dir, 'CHECKLIST.md', 1), true);
  const { recorded, log } = receipt(dir, 'CHECKLIST.md');
  assert.equal(log, `base=${fixBase}\n`);
  assert.equal(recorded.orphanedBaseRefBypassed, undefined);
});

test('a role-fix check refuses when HEAD cannot be read', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unborn-ci-base-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initGitFixture(root);
  const { dir } = freeze(root, 'REVIEW-FIX.md', 'c'.repeat(40));
  assert.throws(() => deterministicChecks.execute(dir, 'REVIEW-FIX.md', 1), /Cannot read HEAD/);
});
