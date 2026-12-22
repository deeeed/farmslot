import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import {
  canonicalJson,
  COMMAND_CAPTURE_FORMAT,
  commandCaptureResolver,
  storeCommandCapture,
  unitEvidenceStore,
} from './command-proof.js';
import { ObservableWorkError } from './errors.js';
import { readGitSubject, repoNameOfRemote } from './git-subject.js';
import { verifyWorkProof } from './proof.js';
import { proveWorkUnit } from './prove.js';
import { createWorkUnit, putWorkUnit, replyToWorkUnit, resolveWorkUnit } from './store.js';
import { waitForWorkUnit } from './wait.js';
import { initial, question, temporaryDirectory } from './work.test-support.js';

function checkout(t: TestContext) {
  const home = temporaryDirectory(t);
  const repo = path.join(home, 'repo');
  const env = { PATH: process.env.PATH, HOME: home };
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: home, env, encoding: 'utf8' }).trim();
  git('init', '-q', repo);
  git('-C', repo, 'remote', 'add', 'origin', 'git@example.com:acme/widgets.git');
  writeFileSync(path.join(repo, 'tracked.txt'), 'one\n');
  git('-C', repo, 'add', 'tracked.txt');
  const author = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
  git('-C', repo, ...author, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'one');
  const options = { root: path.join(home, 'root') };
  const target = { repo: 'acme/widgets', revision: git('-C', repo, 'rev-parse', 'HEAD') };
  return { home, repo, options, target };
}

const recorder = 'test.recorder';

describe('observable work prove', () => {
  it('keeps the run as evidence the unit points at, and verify reports all three checks', async (t) => {
    const { repo, options, target } = checkout(t);
    const { id } = createWorkUnit(initial(), options);
    writeFileSync(path.join(repo, 'report.txt'), 'all green\n');
    const argv = ['sh', '-c', 'echo out; echo err >&2'];
    const proved = await proveWorkUnit(
      id,
      1,
      { argv, cwd: repo, attach: [path.join(repo, 'report.txt')], recorder },
      options,
    );
    assert.deepEqual([proved.passed, proved.exitCode, proved.snapshot.seq], [true, 0, 2]);
    assert.deepEqual(proved.snapshot.proof, {
      format: COMMAND_CAPTURE_FORMAT,
      digest: proved.digest,
      headSha: target.revision,
    });
    const store = unitEvidenceStore(options.root, id);
    const hex = proved.digest.slice('sha256:'.length);
    const manifest = JSON.parse(
      readFileSync(path.join(store, 'bundles', hex, 'bundle.json'), 'utf8'),
    );
    assert.deepEqual(manifest.subject, { ...target, dirty: false });
    assert.deepEqual(manifest.provenance, { source: 'cli-command-capture', recorder });
    assert.deepEqual(
      manifest.attachments.map((file: { name: string }) => file.name),
      ['report.txt'],
    );
    const registry = new Map([[COMMAND_CAPTURE_FORMAT, commandCaptureResolver({ store })]]);
    const report = verifyWorkProof(proved.snapshot.proof, registry, target);
    assert.equal(report.summary, 'verified, passed');
    assert.equal(report.outcomeSource, 'cli-command-capture');
    // The same run again is the same bundle: deterministic bytes, no new revision.
    const again = await proveWorkUnit(
      id,
      2,
      { argv, cwd: repo, attach: [path.join(repo, 'report.txt')], recorder },
      options,
    );
    assert.deepEqual([again.digest, again.snapshot.seq], [proved.digest, 2]);
    // The reader's target moved: the evidence names another commit.
    const moved = verifyWorkProof(proved.snapshot.proof, registry, {
      ...target,
      revision: 'f'.repeat(40),
    });
    assert.deepEqual([moved.targetMatch, moved.verifiedPass], ['mismatch', false]);
  });

  it('never shows a pass for a failed command, changed bytes, a forged result or a dirty tree', async (t) => {
    const { repo, options, target } = checkout(t);
    const { id } = createWorkUnit(initial(), options);
    const failed = await proveWorkUnit(
      id,
      1,
      { argv: ['sh', '-c', 'exit 3'], cwd: repo, recorder },
      options,
    );
    const store = unitEvidenceStore(options.root, id);
    const verify = (runResult?: unknown) =>
      verifyWorkProof(
        failed.snapshot.proof,
        new Map([[COMMAND_CAPTURE_FORMAT, commandCaptureResolver({ store, runResult })]]),
        target,
      );
    assert.deepEqual(
      [verify().executionOutcome, verify().reasons],
      ['failed', ['the command failed (exit code 3)']],
    );
    // A run result rewritten to claim a pass no longer matches the captured exit code.
    const hex = failed.digest.slice('sha256:'.length);
    const resultFile = path.join(store, 'bundles', hex, 'run-result.json');
    const forged = { ...JSON.parse(readFileSync(resultFile, 'utf8')), exitCode: 0, passed: true };
    writeFileSync(resultFile, JSON.stringify(forged));
    assert.deepEqual(verify().reasons, ['the run result does not match the captured run']);
    assert.equal(verify(forged).executionOutcome, 'unverified');
    // One changed byte of the same length is a mismatch, never a pass.
    const [blob] = readdirSync(path.join(store, 'blobs', 'sha256'));
    const blobFile = path.join(store, 'blobs', 'sha256', blob!);
    const bytes = readFileSync(blobFile);
    if (bytes.length) {
      bytes[0] = bytes[0]! ^ 1;
      writeFileSync(blobFile, bytes);
      assert.equal(verify().byteIntegrity, 'mismatch');
    }
    writeFileSync(path.join(repo, 'tracked.txt'), 'changed\n');
    const dirty = createWorkUnit(initial(), options);
    const proved = await proveWorkUnit(
      dirty.id,
      1,
      { argv: ['true'], cwd: repo, recorder },
      options,
    );
    const report = verifyWorkProof(
      proved.snapshot.proof,
      new Map([
        [
          COMMAND_CAPTURE_FORMAT,
          commandCaptureResolver({ store: unitEvidenceStore(options.root, dirty.id) }),
        ],
      ]),
      target,
    );
    assert.deepEqual([report.targetMatch, report.verifiedPass], ['unknown', false]);
  });

  it('refuses before running when the revision moved or a question is open', async (t) => {
    const { home, repo, options } = checkout(t);
    const { id } = createWorkUnit(initial(), options);
    const marker = path.join(home, 'ran');
    const run = { argv: ['touch', marker], cwd: repo, recorder };
    await assert.rejects(proveWorkUnit(id, 7, run, options), { kind: 'conflict' });
    await assert.rejects(
      proveWorkUnit(id, 1, { ...run, argv: ['no-such-command-here'] }, options),
      { kind: 'invalid' },
    );
    // A command line too long for the manifest is refused before it can run.
    await assert.rejects(
      proveWorkUnit(id, 1, { ...run, argv: ['touch', marker, 'x'.repeat(17_000)] }, options),
      {
        kind: 'invalid',
      },
    );
    putWorkUnit(id, 1, question, options);
    await assert.rejects(proveWorkUnit(id, 2, run, options), { kind: 'conflict' });
    assert.throws(() => readFileSync(marker), { code: 'ENOENT' });
  });

  it('reads the subject from Git and names the remote repository', (t) => {
    const { repo, target } = checkout(t);
    assert.deepEqual(readGitSubject(repo), { ...target, dirty: false });
    assert.equal(repoNameOfRemote('https://github.com/acme/widgets.git'), 'acme/widgets');
    assert.equal(repoNameOfRemote('ssh://git@github.com/acme/widgets'), 'acme/widgets');
    assert.throws(() => readGitSubject(temporaryDirectory(t)), ObservableWorkError);
  });
  it('marks a run that changed tracked files as dirty, and keeps the stored evidence on a lost race', async (t) => {
    const { repo, options, target } = checkout(t);
    const { id } = createWorkUnit(initial(), options);
    const edits = await proveWorkUnit(
      id,
      1,
      { argv: ['sh', '-c', 'echo edited > tracked.txt'], cwd: repo, recorder },
      options,
    );
    const store = unitEvidenceStore(options.root, id);
    const registry = new Map([[COMMAND_CAPTURE_FORMAT, commandCaptureResolver({ store })]]);
    const report = verifyWorkProof(edits.snapshot.proof, registry, target);
    assert.deepEqual(
      [edits.passed, report.targetMatch, report.verifiedPass],
      [true, 'unknown', false],
    );
    // Another write lands while the same command runs again: nothing is linked, the evidence is named.
    execFileSync('git', ['-C', repo, 'checkout', '--', 'tracked.txt']);
    const slow = { argv: ['sh', '-c', 'sleep 0.2'], cwd: repo, recorder };
    const first = await proveWorkUnit(id, 2, slow, options);
    const racing = proveWorkUnit(id, 3, slow, options);
    setTimeout(() => putWorkUnit(id, 3, { note: 'moved on' }, options), 50);
    await assert.rejects(racing, {
      kind: 'conflict',
      details: {
        id,
        currentSeq: 4,
        proof: { format: COMMAND_CAPTURE_FORMAT, digest: first.digest },
      },
    });
  });

  it('refuses contradictory manifests and run results that misstate their recorder', (t) => {
    const { home, target } = checkout(t);
    const store = path.join(home, 'evidence');
    const base = {
      subject: { ...target, dirty: false },
      argv: ['true'],
      log: Buffer.from(''),
      truncatedBytes: 0,
      attachments: [],
      recorder,
    };
    const resolve = (digest: string, runResult?: unknown) =>
      verifyWorkProof(
        { format: COMMAND_CAPTURE_FORMAT, digest },
        new Map([[COMMAND_CAPTURE_FORMAT, commandCaptureResolver({ store, runResult })]]),
        target,
      );
    const odd = storeCommandCapture(store, { ...base, exitCode: 0, signal: 'SIGTERM' });
    assert.deepEqual(
      [resolve(odd).byteIntegrity, resolve(odd).verifiedPass],
      ['unresolved', false],
    );
    const digest = storeCommandCapture(store, { ...base, exitCode: 0, signal: null });
    const file = path.join(store, 'bundles', digest.slice('sha256:'.length), 'run-result.json');
    const own = JSON.parse(readFileSync(file, 'utf8'));
    // Handing the capture's own record back as if external still reports who recorded it.
    assert.equal(resolve(digest, own).outcomeSource, 'cli-command-capture');
    writeFileSync(file, canonicalJson({ ...own, source: 'external-run-result' }));
    assert.deepEqual(resolve(digest).reasons, ['the stored run result claims another recorder']);
    // Hand-made manifests with a matching digest: a negative size or an extra key is refused.
    const manifest = JSON.parse(
      readFileSync(path.join(store, 'bundles', digest.slice(7), 'bundle.json'), 'utf8'),
    );
    for (const changed of [
      { ...manifest, log: { ...manifest.log, bytes: -1 } },
      { ...manifest, provenance: { ...manifest.provenance, passed: false } },
      { ...manifest, command: { argv: [''] } },
    ]) {
      const bytes = Buffer.from(canonicalJson(changed));
      const hex = createHash('sha256').update(bytes).digest('hex');
      mkdirSync(path.join(store, 'bundles', hex));
      writeFileSync(path.join(store, 'bundles', hex, 'bundle.json'), bytes);
      assert.equal(resolve(`sha256:${hex}`).byteIntegrity, 'unresolved');
    }
    assert.equal(
      repoNameOfRemote('https://user:SECRET@git.example.com/acme/widgets.git?x=1'),
      'acme/widgets',
    );
    assert.equal(repoNameOfRemote('https://user:SECRET@git.example.com/'), undefined);
  });
});

describe('a proof too large for its unit', () => {
  it('is refused before the command runs', async (t) => {
    const { home, repo: cwd, options } = checkout(t);
    // Valid on its own, and with room for less than a proof.
    const filler = (size: number) => ({ ext: { 'test.filler': { text: 'x'.repeat(size) } } });
    const { id } = createWorkUnit(initial(filler(15_900)), options);
    const marker = path.join(home, 'ran');
    const run = () =>
      proveWorkUnit(
        id,
        1,
        { argv: ['touch', marker], cwd, recorder: 'test', check: 'c'.repeat(100) },
        options,
      );
    await assert.rejects(run, /the limit is 16384/);
    assert.equal(existsSync(marker), false);
  });
});

describe('observable work wait', () => {
  it('wakes on the reply, on a state, or reports a timeout without writing', async (t) => {
    const root = temporaryDirectory(t);
    const options = { root };
    const { id } = createWorkUnit(initial(question), options);
    const waiting = waitForWorkUnit(root, id, {}, { timeoutMs: 5_000 });
    setTimeout(() => replyToWorkUnit(id, 1, 'keep', options), 50);
    const started = Date.now();
    const replied = await waiting;
    assert.deepEqual([replied.outcome, replied.snapshot.seq], ['replied', 2]);
    // Woken by the directory watch, long before the fallback re-read.
    assert.ok(Date.now() - started < 1_500, `took ${Date.now() - started} ms`);
    await assert.rejects(waitForWorkUnit(root, id, { sinceSeq: 2 }, { timeoutMs: 100 }), {
      kind: 'timeout',
      exitCode: 6,
      details: { id, currentSeq: 2 },
    });
    // A question closed and replaced before the waiter reads again is not the one it waited on.
    const replaced = createWorkUnit(initial(question), options);
    const waitingOnFirst = waitForWorkUnit(root, replaced.id, {}, { timeoutMs: 5_000 });
    resolveWorkUnit(replaced.id, 1, 'withdraw', 'running', options);
    putWorkUnit(replaced.id, 2, question, options);
    replyToWorkUnit(replaced.id, 3, 'keep', options);
    assert.equal((await waitingOnFirst).outcome, 'closed');
    const plain = createWorkUnit(initial(), options);
    assert.equal((await waitForWorkUnit(root, plain.id, {})).outcome, 'no-question');
    putWorkUnit(plain.id, 1, { state: 'cancelled' }, options);
    await assert.rejects(waitForWorkUnit(root, plain.id, { until: 'done' }), {
      kind: 'conflict',
    });
  });
});
