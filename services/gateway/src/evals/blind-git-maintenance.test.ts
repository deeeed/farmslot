import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { type BlindGitSpec, buildBlindGitCommand } from './blind-git.js';

test('blind isolate and restore suppress automatic maintenance without persisting config', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'blind-maintenance-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  mkdirSync(repo);
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_PARAMETERS: '',
    GIT_CONFIG_COUNT: '0',
  };
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], {
      env,
      encoding: 'utf8',
    }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'gc.auto', '1');
  git('config', 'maintenance.auto', 'true');
  writeFileSync(path.join(repo, 'value.txt'), 'base\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  // Two loose objects in Git's sampled bucket exceed gc.auto=1's threshold.
  let sampled = 0;
  for (let i = 0; sampled < 2; i++) {
    const content = `synthetic loose object ${i}`;
    const hash = createHash('sha1')
      .update(`blob ${Buffer.byteLength(content)}\0${content}`)
      .digest('hex');
    if (!hash.startsWith('17')) continue;
    execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], { env, input: content });
    sampled++;
  }
  // Prove the fixture is eligible without allowing the control to detach or pack.
  const hook = path.join(repo, '.git/hooks/pre-auto-gc');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const controlTrace = path.join(root, 'control.jsonl');
  execFileSync('git', ['-C', repo, 'gc', '--auto', '--no-detach'], {
    env: { ...env, GIT_TRACE2_EVENT: controlTrace },
    timeout: 30_000,
  });
  assert.match(readFileSync(controlTrace, 'utf8'), /pre-auto-gc/);
  const config = readFileSync(path.join(repo, '.git/config'), 'utf8');
  const spec: BlindGitSpec = {
    slotId: 'fixture-slot',
    slotEpoch: 1,
    repo,
    capsule: path.join(root, 'capsule'),
    runId: 'fixture-trial',
    branch: 'eval/fixture',
    baseSha,
    referenceCommits: [],
  };
  for (const action of ['isolate', 'restore'] as const) {
    const trace = path.join(root, `${action}.jsonl`);
    execFileSync('bash', ['-c', buildBlindGitCommand(action, spec)], {
      env: {
        ...env,
        GIT_TRACE2_EVENT: trace,
        GIT_TRACE2_CONFIG_PARAMS: 'gc.auto,maintenance.auto',
      },
      timeout: 30_000,
    });
    const events = readFileSync(trace, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    for (const [key, value] of [
      ['gc.auto', '0'],
      ['maintenance.auto', 'false'],
    ]) {
      const settings = events.filter((event) => event.event === 'def_param' && event.param === key);
      assert.ok(settings.length > 0, `${action} traced ${key}`);
      assert.ok(
        settings.some((event) => event.scope === 'command' && event.value === value),
        `${action} must suppress ${key} at command scope`,
      );
    }
    assert.deepEqual(
      events.filter(
        (event) =>
          event.event === 'child_start' &&
          event.argv.some((arg: string) => /^(maintenance|gc)$/.test(arg)),
      ),
      [],
    );
  }
  assert.equal(readFileSync(path.join(repo, '.git/config'), 'utf8'), config);
});

const cloneEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_PARAMETERS: '',
  GIT_CONFIG_COUNT: '0',
};

/** A `--filter=blob:none` clone checked out past `baseSha`, whose blobs it lacks. */
function partialClone(t: TestContext, options: { sparse?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'blind-partial-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const repo = path.join(root, 'slot');
  const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...identity, '-c', 'commit.gpgsign=false', ...args], {
      env: cloneEnv,
      encoding: 'utf8',
    }).trim();
  const commit = (text: string) => {
    for (const name of ['one', 'two', 'three'])
      writeFileSync(path.join(source, `${name}.txt`), `${text} ${name}\n`);
    git(source, 'add', '.');
    git(source, 'commit', '-qm', text);
    return git(source, 'rev-parse', 'HEAD');
  };
  mkdirSync(source);
  git(source, 'init', '-q', '-b', 'main');
  git(source, 'config', 'uploadpack.allowFilter', 'true');
  const baseSha = commit('base');
  commit('later');
  git(root, 'clone', '-q', '--filter=blob:none', `file://${source}`, repo);
  if (options.sparse) git(repo, 'sparse-checkout', 'set', '--no-cone', '/one.txt');
  const missing = () =>
    git(repo, 'rev-list', '--objects', '--no-walk', '--missing=print', baseSha).match(/^\?/gm)
      ?.length ?? 0;
  const spec: BlindGitSpec = {
    slotId: 'partial-fixture',
    slotEpoch: 1,
    repo,
    capsule: path.join(root, '.farmslot-blind-evals/partial-fixture/trial-1'),
    runId: 'trial',
    branch: 'eval/trial',
    baseSha,
    referenceCommits: [],
  };
  return { root, source, repo, spec, missing, git };
}

/** Runs `isolate` after `patch`, which may change the script's globals `g` or the action itself. */
const isolateWith = (patch: string, spec: BlindGitSpec, ...args: string[]) =>
  spawnSync(
    'python3',
    [
      '-c',
      `import json, os, runpy, sys
blind = runpy.run_path(sys.argv[1], run_name='fixture')
g = blind['isolate'].__globals__
prefetch = blind['prefetch_partial_clone']
${patch}
print(json.dumps(blind['isolate'](json.loads(sys.argv[2]))))`,
      new URL('./blind-git.py', import.meta.url).pathname,
      JSON.stringify(spec),
      ...args,
    ],
    { env: cloneEnv, encoding: 'utf8', timeout: 4500 },
  );

// The origin disappears as soon as hydration ends: everything after it must work offline.
const OFFLINE_AFTER = (hydrate: string) => `def hydrate(*args):
    ${hydrate}
    os.rename(sys.argv[3], sys.argv[3] + '-gone')
g['prefetch_partial_clone'] = hydrate`;

for (const sparse of [false, true]) {
  const label = sparse ? 'sparse partial clone' : 'partial clone';
  test(`blind isolate hydrates a ${label} so its checkout works offline`, (t) => {
    const { repo, source, spec, missing, git } = partialClone(t, { sparse });
    assert.equal(missing(), 3);
    const config = readFileSync(path.join(repo, '.git/config'), 'utf8');
    const isolated = isolateWith(OFFLINE_AFTER('prefetch(*args)'), spec, source);
    assert.equal(isolated.status, 0, isolated.stderr);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), spec.baseSha);
    for (const name of ['one', 'two', 'three'])
      assert.equal(readFileSync(path.join(repo, `${name}.txt`), 'utf8'), `base ${name}\n`);
    assert.equal(git(repo, 'status', '--porcelain'), '', 'the worker starts from a clean tree');
    assert.equal(
      readFileSync(path.join(spec.capsule, 'original.entry/config'), 'utf8'),
      config,
      'hydration leaves the slot repository configuration alone',
    );
    const restored = isolateWith("blind['isolate'] = blind['restore']", spec);
    assert.equal(restored.status, 0, restored.stderr);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), spec.baseSha);
    assert.equal(
      git(repo, 'status', '--porcelain'),
      '',
      'the slot is clean after an offline restore',
    );
  });

  test(`blind isolate of an unhydrated ${label} fails offline and restores the slot`, (t) => {
    const { repo, source, spec, git } = partialClone(t, { sparse });
    const head = git(repo, 'rev-parse', 'HEAD');
    const isolated = isolateWith(OFFLINE_AFTER('pass'), spec, source);
    assert.notEqual(isolated.status, 0);
    assert.match(isolated.stderr, /does not appear to be a git repository/);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
    assert.equal(readFileSync(path.join(repo, 'one.txt'), 'utf8'), 'later one\n');
  });
}

test('blind prefetch asks the origin once for every missing object', (t) => {
  const { repo, root, spec, git } = partialClone(t);
  const uploadPack = path.join(root, 'upload-pack');
  const calls = path.join(root, 'calls');
  writeFileSync(uploadPack, `#!/bin/sh\necho call >> '${calls}'\nexec git-upload-pack "$@"\n`, {
    mode: 0o700,
  });
  git(repo, 'config', 'remote.origin.uploadpack', uploadPack);
  const isolated = isolateWith('', spec);
  assert.equal(isolated.status, 0, isolated.stderr);
  assert.equal(readFileSync(calls, 'utf8'), 'call\n');
});

test('blind prefetch refuses at its deadline, before any capsule exists', (t) => {
  const { repo, root, spec, missing, git } = partialClone(t);
  const uploadPack = path.join(root, 'upload-pack');
  writeFileSync(uploadPack, '#!/bin/sh\nexec sleep 3\n', { mode: 0o700 });
  git(repo, 'config', 'remote.origin.uploadpack', uploadPack);
  const stalled = isolateWith("g['PREFETCH_TIMEOUT_S'] = 0.3", spec);
  assert.notEqual(stalled.status, 0);
  assert.match(stalled.stderr, /missing from this partial clone and could not be fetched/);
  assert.equal(existsSync(spec.capsule), false);
  assert.equal(missing(), 3);
});
