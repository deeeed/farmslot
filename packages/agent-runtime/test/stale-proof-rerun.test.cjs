const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { after, describe, test } = require('node:test');

const proofArtifacts = require('../scripts/proof-artifacts.cjs');
const { CHECKLIST_TARGET_MANIFEST } = require('../scripts/checklist-target.cjs');

const helper = path.resolve(__dirname, '..', 'scripts', 'mark-checklist-step.cjs');
const root = mkdtempSync(path.join(tmpdir(), 'farmslot-stale-proof-'));
after(() => rmSync(root, { recursive: true, force: true }));

// Cohort B run ext-48422: the template reruns the unchanged recipe into the declared proof
// directory after the proof row was marked. A worker that misses the re-mark is refused, and
// on an unattended run that refusal used to write `blocked` before it could act on it.
const FIXED = 'artifacts/recipe-fixed-proof';
const RECIPE = '{"workflow":{"entry":"done"}}\n';
const rerunTask = (name, rows) => {
  const dir = path.join(root, name);
  mkdirSync(path.join(dir, 'artifacts'), { recursive: true });
  mkdirSync(path.join(dir, 'inputs'));
  writeFileSync(path.join(dir, CHECKLIST_TARGET_MANIFEST), '{"checklist":"CHECKLIST.md"}\n');
  writeFileSync(path.join(dir, 'CHECKLIST.md'), `# Worker: Proof — DEMO-1\n\n${rows.join('\n')}\n`);
  const contract = {
    schemaVersion: 1,
    flowType: 'fix-bug',
    mode: 'autonomous',
    requireSignal: true,
    unattendedCompletion: true,
    commands: {
      complete: { report: 'artifacts/report.md', artifacts: ['artifacts/report.md'] },
      'no-change': { artifacts: [] },
      blocked: { artifacts: [] },
    },
    whenPresent: [],
    proofArtifacts: proofArtifacts.declarations(rows.join('\n'), 'CHECKLIST.md'),
  };
  writeFileSync(
    path.join(dir, 'inputs', 'worker-terminal-contract.json'),
    `${JSON.stringify(contract, null, 2)}\n`,
  );
  writeFileSync(path.join(dir, 'artifacts', 'report.md'), '# Report\n\nDone.\n');
  writeFileSync(path.join(dir, 'artifacts', 'learnings.md'), '- Nothing relevant.\n');
  return dir;
};
const mark = (dir, ...args) =>
  new Promise((resolve) => {
    execFile(process.execPath, [helper, dir, ...args], (error, stdout, stderr) =>
      resolve({ status: error ? error.code : 0, stdout, stderr }),
    );
  });
const signal = (dir) => JSON.parse(readFileSync(path.join(dir, 'SIGNAL.json'), 'utf8'));
const attempt = (dir, name) => {
  mkdirSync(path.join(dir, FIXED, name), { recursive: true });
  writeFileSync(path.join(dir, FIXED, name, 'recipe.json'), RECIPE);
};
// Moves the recorded claim behind the evidence instead of sleeping past it.
const rewindClaim = (dir, step) => {
  const current = signal(dir);
  const event = current.checklistTiming.events.find((entry) => entry.stepNumber === step);
  event.checkedAt = new Date(proofArtifacts.evidence(dir, FIXED).mtimeMs - 1000).toISOString();
  delete event.remarkedAt;
  writeFileSync(path.join(dir, 'SIGNAL.json'), `${JSON.stringify(current, null, 2)}\n`);
};
const ROWS = [
  `- [ ] 1. Run the required recipe [PROOF: ${FIXED}]`,
  '- [ ] 2. Repeat proof and re-mark the verified claim',
  '- [ ] 3. Finish with `<task>/mark complete --mark-last`',
];
// The rerun cases start here, so the marks behind it run once.
const marked = (async () => {
  const dir = rerunTask('marked', ROWS);
  assert.equal((await mark(dir, 'start')).status, 0);
  attempt(dir, 'first');
  assert.equal((await mark(dir, '1')).status, 0);
  attempt(dir, 'repeat');
  assert.equal((await mark(dir, '2')).status, 0);
  return dir;
})();
const rerunAfterMark = async (name) => {
  const dir = path.join(root, name);
  cpSync(await marked, dir, { recursive: true });
  rewindClaim(dir, 1);
  return dir;
};

describe('proof rerun after its mark on an unattended run', { concurrency: 4 }, () => {
  test('a refusal over a rerun keeps the run open, and re-marking completes it', async () => {
    // The refusal stands, the run stays open, and doing what it says completes the run.
    const rerun = await rerunAfterMark('rerun');
    const refused = await mark(rerun, 'complete', '--mark-last');
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /step 1: its declared proof .* mark the step again/);
    assert.match(refused.stderr, /This refusal does not end the run/);
    assert.equal(signal(rerun).status, 'running');
    assert.equal(signal(rerun).disposition, undefined);
    assert.equal(
      (await mark(rerun, 'complete')).status,
      1,
      'repeating complete alone proves nothing',
    );
    assert.equal(signal(rerun).status, 'running');
    assert.equal((await mark(rerun, '1')).status, 0);
    const completed = await mark(rerun, 'complete');
    assert.equal(completed.status, 0, completed.stdout + completed.stderr);
    assert.equal(signal(rerun).status, 'complete');
    assert.equal(signal(rerun).disposition, 'fixed');
  });

  // Anything besides the late claim still ends the run, with every cause on record.
  const breakages = {
    'proof removed': [
      (dir) => rmSync(path.join(dir, FIXED), { recursive: true }),
      /declared proof artifacts\/recipe-fixed-proof is missing/,
    ],
    'proof emptied': [
      (dir) => {
        rmSync(path.join(dir, FIXED), { recursive: true });
        mkdirSync(path.join(dir, FIXED));
      },
      /declared proof artifacts\/recipe-fixed-proof is empty/,
    ],
    'recipe differs from its run copy': [
      (dir) => {
        const run = path.join(dir, 'artifacts', 'recipe-run');
        mkdirSync(run);
        writeFileSync(path.join(run, 'recipe.json'), RECIPE);
        writeFileSync(
          path.join(dir, 'artifacts', 'recipe.json'),
          '{"workflow":{"entry":"weakened"}}\n',
        );
      },
      /recipe-run\/recipe\.json does not match artifacts\/recipe\.json/,
    ],
  };
  for (const [name, [breakProof, reason]] of Object.entries(breakages)) {
    test(`${name} ends the run`, async () => {
      const dir = await rerunAfterMark(name);
      breakProof(dir);
      const ended = await mark(dir, 'complete', '--mark-last');
      assert.equal(ended.status, 1, name);
      assert.match(ended.stderr, /the refusal above ended it/, name);
      assert.equal(signal(dir).status, 'blocked', name);
      assert.match(signal(dir).reason, reason, name);
    });
  }

  test('marking a completion row again restates its own claim', async () => {
    // When the completion row itself declares the proof, marking it again runs `complete`, which
    // ticks open rows only. The row's own claim has to be restated or that refusal never clears.
    const lastRow = rerunTask('rerun-last-row', [
      `- [ ] 1. Run the recipe, then \`<task>/mark complete --mark-last\` [PROOF: ${FIXED}]`,
    ]);
    attempt(lastRow, 'first');
    assert.equal((await mark(lastRow, 'start')).status, 0);
    assert.equal(
      (await mark(lastRow, 'blocked', '--mark-last', '--reason', 'device offline')).status,
      0,
    );
    assert.equal((await mark(lastRow, 'start')).status, 0);
    attempt(lastRow, 'repeat');
    rewindClaim(lastRow, 1);
    assert.equal((await mark(lastRow, 'complete')).status, 1);
    assert.equal(signal(lastRow).status, 'running');
    const remarked = await mark(lastRow, '1');
    assert.equal(remarked.status, 0, remarked.stdout + remarked.stderr);
    assert.equal(signal(lastRow).status, 'complete');
  });

  test('an unreadable proof on a completion row still ends the run', async () => {
    // An unreadable proof on that row is completion's to refuse, and still ends the run.
    const unreadable = rerunTask('rerun-unreadable', [
      `- [ ] 1. Run the recipe, then \`<task>/mark complete --mark-last\` [PROOF: ${FIXED}]`,
    ]);
    attempt(unreadable, 'first');
    assert.equal(
      (await mark(unreadable, 'blocked', '--mark-last', '--reason', 'device offline')).status,
      0,
    );
    assert.equal((await mark(unreadable, 'start')).status, 0);
    rmSync(path.join(unreadable, FIXED), { recursive: true });
    symlinkSync(path.join(unreadable, FIXED), path.join(unreadable, FIXED));
    assert.equal((await mark(unreadable, '1')).status, 1);
    assert.equal(signal(unreadable).status, 'blocked');
    assert.match(signal(unreadable).reason, /Proof declarations cannot be validated: ELOOP/);
  });

  // The final row's tick is a claim even when the completion that ticked it was refused: proof it
  // declares and is rewritten before the retry is stale too, not unclaimed.
  const FINAL = 'artifacts/final-capture.json';
  const twoProofTask = async (name) => {
    const dir = rerunTask(name, [
      ROWS[0],
      `- [ ] 2. Capture, then \`<task>/mark complete --mark-last\` [PROOF: ${FINAL}]`,
    ]);
    attempt(dir, 'first');
    assert.equal((await mark(dir, 'start')).status, 0);
    assert.equal((await mark(dir, '1')).status, 0);
    attempt(dir, 'repeat');
    rewindClaim(dir, 1);
    writeFileSync(path.join(dir, FINAL), '{}\n');
    return dir;
  };

  for (const from of ['running', 'blocked']) {
    test(`a final tick refused from a ${from} signal keeps its claim time`, async () => {
      const dir = await twoProofTask(`two-proofs-${from}`);
      if (from === 'blocked')
        assert.equal((await mark(dir, 'blocked', '--reason', 'device offline')).status, 0);
      const before = signal(dir);
      assert.equal((await mark(dir, 'complete', '--mark-last')).status, 1);
      const { checklistTiming, ...verdict } = signal(dir);
      const { checklistTiming: _timing, ...unchanged } = before;
      assert.deepEqual(verdict, unchanged);
      assert.deepEqual(
        checklistTiming.events.map((event) => event.stepNumber),
        [1, 2],
      );
      if (from === 'blocked') assert.equal((await mark(dir, 'start')).status, 0);
      const later = new Date(Date.now() + 60_000);
      writeFileSync(path.join(dir, FINAL), '{"rewritten":true}\n');
      utimesSync(path.join(dir, FINAL), later, later);
      assert.equal((await mark(dir, '1')).status, 0);
      const unclaimed = await mark(dir, 'complete');
      assert.equal(unclaimed.status, 1, unclaimed.stdout + unclaimed.stderr);
      assert.match(unclaimed.stderr, /step 2: its declared proof .* mark the step again/);
      assert.equal(signal(dir).status, 'running');
    });
  }

  // The competing mark runs as the artifact checker starts: after the completion ticked its row
  // and read the signal, and before it is refused.
  const during = path.join(root, 'during-validation.cjs');
  writeFileSync(
    during,
    `if (/check-task-artifact-contract\\.mjs$/.test(process.argv[1] ?? '')) {
      const env = { ...process.env, NODE_OPTIONS: '', FARMSLOT_SIGNAL_ATTEMPT_ID: 'competing' };
      const args = JSON.parse(process.env.COMPETING_MARK);
      require('node:child_process').execFileSync(process.execPath, args, { env });
    }`,
  );
  for (const competing of [['blocked', '--reason', 'device offline'], ['start']]) {
    test(`mark ${competing[0]} during validation survives the refusal, with the claim`, async () => {
      const dir = await twoProofTask(`two-proofs-during-${competing[0]}`);
      const refused = await new Promise((resolve) => {
        const env = {
          ...process.env,
          NODE_OPTIONS: `--require ${JSON.stringify(during)}`,
          COMPETING_MARK: JSON.stringify([helper, dir, ...competing]),
        };
        const args = [helper, dir, 'complete', '--mark-last'];
        execFile(process.execPath, args, { env }, (error) => resolve(error?.code ?? 0));
      });
      assert.equal(refused, 1);
      const after = signal(dir);
      if (competing[0] === 'blocked') {
        assert.equal(after.status, 'blocked');
        assert.equal(after.reason, 'device offline');
      } else {
        assert.equal(after.status, 'running');
        assert.equal(after.attemptId, 'competing');
      }
      assert.deepEqual(
        after.checklistTiming.events.map((event) => event.stepNumber),
        [1, 2],
      );
    });
  }
});
