import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { shSingleQuote as q } from '../../../../scripts/lib/shell-quote.mjs';

import { type BlindGitSpec, buildBlindGitCommand, withBlindTrialBoundary } from './blind-git.js';

test(
  'a blind worker keeps its temp files in the trial directory and cannot add a Git remote',
  { skip: process.platform !== 'darwin' && 'needs macOS /private/tmp' },
  (t) => {
    const root = realpathSync(mkdtempSync(path.join(os.homedir(), '.blind-shared-tmp-')));
    t.after(() => rmSync(root, { recursive: true }));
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
    const blind = (script: string) => {
      const result = spawnSync(
        '/bin/sh',
        ['-c', withBlindTrialBoundary(script, { capsule, baseSha: spec.baseSha })],
        { cwd: repo, env: gitEnv, encoding: 'utf8', timeout: 10_000 },
      );
      assert.ifError(result.error);
      return result;
    };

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

    // zsh writes a heredoc to $TMPPREFIX*, whatever TMPDIR says.
    const heredoc = `/bin/zsh -fc ${q('cat <<EOF\nhello\nEOF')}`;
    const written = blind(heredoc);
    assert.equal(written.status, 0, written.stderr);
    assert.equal(written.stdout, 'hello\n');
    const prefix = blind(`/bin/zsh -fc ${q('print -r -- "$TMPPREFIX" "$CLAUDE_CODE_TMPDIR"')}`);
    assert.equal(prefix.stdout, `${own}/zsh ${own}\n`);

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
    const attempts = path.join(capsule, 'boundary/attempts.log');
    rmSync(attempts);
    blind(
      'git remote add origin https://user:FAKE_SECRET@github.com/owner/reference.git?token=FAKE_SECRET',
    );
    assert.doesNotMatch(readFileSync(attempts, 'utf8'), /FAKE_SECRET/u);
    assert.equal(command('verify').githubAttempt, `git ${remoteCalls[0]}`);
  },
);
