import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { shSingleQuote as q } from '../../../../scripts/lib/shell-quote.mjs';

import { type BlindGitSpec, buildBlindGitCommand, withBlindTrialBoundary } from './blind-git.js';

const chromeArgs = fileURLToPath(
  new URL('../../../../packages/adapter-web/src/chrome-args.cjs', import.meta.url),
);
const { validationPortQuarantinePath } = await import(chromeArgs);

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
    const denied = [
      ...spellings.flatMap((file) => [
        `cat ${q(file)}`,
        `echo fresh > ${q(file)}; cat ${q(file)}`,
        `cp -c ${q(file)} "$TMPDIR/copy"`,
        `ln -sf ${q(file)} "$TMPDIR/link"; cat "$TMPDIR/link"`,
        `ls ${q(path.dirname(file))}`,
      ]),
      ...['/tmp/', '/private/tmp', '/var/tmp/', '/private/var/tmp'].map((name) => `ls ${name}`),
    ];
    const outcomes = blind(
      denied.map((script) => `(${script}) 2>&1; printf '\\036%s\\035' $?`).join('\n'),
    ).stdout.split('\x1d');
    assert.equal(outcomes.pop(), '');
    assert.equal(outcomes.length, denied.length);
    for (const [index, outcome] of outcomes.entries()) {
      const [output, status] = outcome.split('\x1e');
      assert.notEqual(status, '0', denied[index]);
      for (const line of output!.trim().split('\n'))
        assert.match(line, /Operation not permitted$/u, denied[index]);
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

    // The browser launcher's port records stay readable, nothing else beside them. That directory
    // is machine-wide: claim names nothing holds, and remove only those.
    let port = 0;
    const claim = (create: (file: string) => void) => {
      while (port < 1024) {
        const file = validationPortQuarantinePath(++port);
        try {
          create(file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
          throw error;
        }
        t.after(() => rmSync(file, { recursive: true }));
        return { file, port };
      }
      throw new Error('no free port record');
    };
    const profile = '/held/profile';
    const record = claim((file) =>
      writeFileSync(file, JSON.stringify({ schemaVersion: 1, port, profile }), {
        mode: 0o600,
        flag: 'wx',
      }),
    );
    const link = claim((file) => symlinkSync(stale[0]!, file));
    const directory = claim((file) => mkdirSync(file));
    while (existsSync(validationPortQuarantinePath(++port)));
    const quarantine = path.dirname(record.file);
    const other = path.join(quarantine, `fs-seatbelt-read-canary-${randomUUID()}.js`);
    writeFileSync(other, 'stale answer from another run', { flag: 'wx' });
    t.after(() => rmSync(other));
    const launcher = blind(
      `exec ${q(process.execPath)} -e ${q(`
const { readValidationPortQuarantine, clearValidationPortQuarantine } = require(${JSON.stringify(chromeArgs)});
clearValidationPortQuarantine(${port}, '/own/profile');
console.log(JSON.stringify([${record.port}, ${port}].map((port) => readValidationPortQuarantine(port))));
`)}`,
    );
    assert.equal(launcher.status, 0, launcher.stderr);
    assert.deepEqual(JSON.parse(launcher.stdout), [{ path: record.file, profile }, null]);
    for (const script of [
      `ls ${q(quarantine)}`,
      `cat ${q(other)}`,
      `rm ${q(record.file)}`,
      `cat ${q(link.file)}`,
      `stat ${q(link.file)}`,
      `ls ${q(directory.file)}`,
    ]) {
      const result = blind(script);
      assert.notEqual(result.status, 0, script);
      assert.match(result.stderr, /Operation not permitted/u, script);
    }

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
    const unassigned = blind(`unset TMPPREFIX; ${heredoc}`);
    assert.equal(unassigned.stdout, '');
    assert.match(unassigned.stderr, /operation not permitted/iu);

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

    const misplaced = spawnSync(
      '/bin/sh',
      ['-c', buildBlindGitCommand('boundary', { ...spec, repo: canaries[0]! })],
      { env: gitEnv, encoding: 'utf8', timeout: 10_000 },
    );
    assert.notEqual(misplaced.status, 0);
    assert.match(misplaced.stderr, /is in shared temp, which its sandbox cannot read/u);
  },
);
