import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { shSingleQuote as q } from '../../../../scripts/lib/shell-quote.mjs';

import { type BlindGitSpec, buildBlindGitCommand, withBlindTrialBoundary } from './blind-git.js';

test(
  'a blind worker reads nothing other runs left in shared /tmp or /var/tmp, and cannot add a Git remote',
  { skip: process.platform !== 'darwin' && 'needs macOS sandbox-exec' },
  (t) => {
    // In the real home: macOS puts os.tmpdir() under /var/folders, beside the denied trees.
    const root = realpathSync(mkdtempSync(path.join(os.homedir(), '.blind-shared-tmp-')));
    const canaries = ['/private/tmp', '/private/var/tmp'].map((directory) =>
      mkdtempSync(path.join(directory, 'fs-seatbelt-read-canary-')),
    );
    t.after(() => {
      for (const directory of [root, ...canaries]) rmSync(directory, { recursive: true });
    });
    const repo = path.join(root, 'checkout');
    mkdirSync(repo);
    const gitEnv = {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: os.tmpdir(),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    };
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, ...args], { env: gitEnv, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    git('commit', '-q', '--allow-empty', '-m', 'base');
    const capsule = path.join(root, '.farmslot-blind-evals/slot/run-epoch');
    const spec: BlindGitSpec = {
      repo,
      capsule,
      slotId: 'slot',
      slotEpoch: 1,
      runId: 'run',
      branch: 'eval/run',
      baseSha: git('rev-parse', 'HEAD'),
      referenceCommits: [],
    };
    const command = (action: 'isolate' | 'boundary' | 'verify') =>
      JSON.parse(
        execFileSync('/bin/sh', ['-c', buildBlindGitCommand(action, spec)], {
          env: gitEnv,
          encoding: 'utf8',
          timeout: 10_000,
        }),
      );
    command('isolate');
    command('boundary');
    const own = realpathSync(path.join(capsule, 'boundary/tmp'));
    t.after(() => rmSync(own, { recursive: true, force: true }));
    const stale = canaries.map((directory) => path.join(directory, 'bundle.js'));
    for (const file of stale) writeFileSync(file, 'stale answer from another run');
    const spellings = [...stale, ...stale.map((file) => file.slice('/private'.length))];
    const blind = (script: string) => {
      const result = spawnSync(
        '/bin/sh',
        ['-c', withBlindTrialBoundary(script, { capsule, baseSha: spec.baseSha })],
        { cwd: repo, env: gitEnv, encoding: 'utf8', timeout: 10_000 },
      );
      assert.ifError(result.error);
      return result;
    };

    // The incident: the denied write left the stale file, which the worker then read.
    for (const file of spellings)
      for (const script of [
        `cat ${q(file)}`,
        `echo fresh > ${q(file)}; cat ${q(file)}`,
        `cp -c ${q(file)} "$TMPDIR/copy"`,
        `ln -s ${q(file)} "$TMPDIR/link"; cat "$TMPDIR/link"`,
        `ls ${q(path.dirname(file))}`,
      ]) {
        const result = blind(script);
        assert.notEqual(result.status, 0, script);
        assert.match(result.stderr, /Operation not permitted/u, script);
        assert.doesNotMatch(result.stdout, /stale|bundle/u, script);
        rmSync(path.join(own, 'link'), { force: true });
      }
    for (const directory of ['/tmp/', '/private/tmp', '/var/tmp/', '/private/var/tmp']) {
      const listing = blind(`ls ${directory}`);
      assert.notEqual(listing.status, 0, directory);
      assert.equal(listing.stdout, '');
      assert.match(listing.stderr, /Operation not permitted/u);
    }
    // Direct calls, since the tools above stat the source first.
    const imports = blind(
      `exec python3 -c ${q(`
import ctypes, json, os
libc = ctypes.CDLL(None, use_errno=True)
def clone(source, target):
    if libc.clonefile(source.encode(), target.encode(), 0):
        raise OSError(ctypes.get_errno(), 'clonefile')
results = []
for source in ${JSON.stringify(spellings)}:
    for directory in [os.environ['TMPDIR'], ${JSON.stringify(repo)}]:
        for move in [os.link, clone, os.rename]:
            try:
                move(source, directory + '/imported')
                results.append('ALLOWED')
            except PermissionError:
                results.append('EPERM')
print(json.dumps(results))
`)}`,
    );
    assert.equal(imports.status, 0, imports.stderr);
    assert.deepEqual(JSON.parse(imports.stdout), Array(spellings.length * 6).fill('EPERM'));
    for (const file of stale)
      assert.equal(readFileSync(file, 'utf8'), 'stale answer from another run');

    const usable = blind(
      [
        `set -e; test "$(realpath "$TMPDIR")" = ${q(own)}`,
        'echo own > "$TMPDIR/own-file.txt"',
        'test "$(cat "$TMPDIR/own-file.txt")" = own',
        `test "$(cat ${q(path.join(own, 'own-file.txt'))})" = own`,
        `test "$(cat ${q(path.join(own.slice('/private'.length), 'own-file.txt'))})" = own`,
        `test "$(cat ${q(path.join(capsule, 'boundary/tmp/own-file.txt'))})" = own`,
        'test "$(ls "$TMPDIR/own-file.txt")" = "$TMPDIR/own-file.txt"',
        'file=$(mktemp); echo made > "$file"; test "$(cat "$file")" = made',
        'directory=$(mktemp -d); test -d "$directory"',
        'stat /tmp /private/tmp /var/tmp /private/var/tmp >/dev/null',
        `${q(process.execPath)} -e ${q(
          `const fs = require('node:fs'), os = require('node:os');
           const d = fs.mkdtempSync(os.tmpdir() + '/n-'); fs.writeFileSync(d + '/f', 'node');
           if (fs.readFileSync(fs.realpathSync(d) + '/f', 'utf8') !== 'node') process.exit(3);`,
        )}`,
        `python3 -c ${q(
          "import tempfile; f = tempfile.NamedTemporaryFile('w+'); f.write('py'); f.seek(0); assert f.read() == 'py'",
        )}`,
        `test "$(command -v git)" = ${q(path.join(capsule, 'boundary/bin/git'))}`,
        'git status --porcelain',
        'test -z "$(git remote)$(git remote -v)"',
        'git commit -q --allow-empty -m candidate',
      ].join('\n'),
    );
    assert.equal(usable.status, 0, usable.stderr);
    assert.equal(git('log', '-1', '--format=%s'), 'candidate');
    assert.equal(command('verify').githubAttempt, undefined);

    const config = path.join(repo, '.git/config');
    const before = readFileSync(config, 'utf8');
    const url = 'https://github.com/owner/reference.git';
    const remoteCalls = [
      `remote add origin ${url}`,
      `remote set-url origin ${url}`,
      `config remote.origin.url ${url}`,
    ];
    for (const call of remoteCalls) {
      const result = blind(`git ${call}`);
      assert.equal(result.status, 1, call);
      assert.match(result.stderr, /Changing Git remotes is unavailable/u);
    }
    assert.equal(
      readFileSync(path.join(capsule, 'boundary/attempts.log'), 'utf8'),
      remoteCalls.map((call) => `git ${call}\n`).join(''),
    );
    assert.equal(readFileSync(config, 'utf8'), before);
    assert.equal(command('verify').githubAttempt, `git ${remoteCalls[0]}`);
    // The gateway stores the attempt with the result, so a URL's credentials stay out of it.
    rmSync(path.join(capsule, 'boundary/attempts.log'));
    blind('git remote add origin https://user:FAKE_SECRET@github.com/owner/reference.git');
    assert.equal(command('verify').githubAttempt, `git ${remoteCalls[0]}`);

    const misplaced = spawnSync(
      '/bin/sh',
      ['-c', buildBlindGitCommand('boundary', { ...spec, repo: canaries[0]! })],
      { env: gitEnv, encoding: 'utf8', timeout: 10_000 },
    );
    assert.notEqual(misplaced.status, 0);
    assert.match(misplaced.stderr, /is in shared temp, which its sandbox cannot read/u);
  },
);
