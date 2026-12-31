import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('boundary ps refuses environment output in every option form and passes other calls through', (t) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'blind-ps-')));
  t.after(() => rmSync(root, { recursive: true }));
  const real = path.join(root, 'real-ps');
  writeFileSync(real, '#!/bin/sh\necho "RAN $COMMAND_MODE $*"\n', { mode: 0o700 });
  const extracted = spawnSync(
    'python3',
    [
      '-c',
      "import runpy, sys; print(runpy.run_path(sys.argv[1], run_name='fixture')['PS_WRAPPER'], end='')",
      fileURLToPath(new URL('./blind-git.py', import.meta.url)),
    ],
    { encoding: 'utf8', timeout: 4500 },
  );
  assert.equal(extracted.status, 0, extracted.stderr);
  const wrapper = path.join(root, 'ps');
  assert.ok(extracted.stdout.includes(' /bin/ps "$@"'));
  writeFileSync(wrapper, extracted.stdout.replace('/bin/ps', real), { mode: 0o700 });
  const ps = (...args: string[]) =>
    spawnSync(wrapper, args, {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', COMMAND_MODE: 'legacy' },
    });
  for (const args of [
    ['eww', '-p', '1'],
    ['e'],
    ['axe'],
    ['-E'],
    ['-e'],
    ['-axE', '-o', 'pid'],
    ['-ww', '-p', '1', '-E'],
    ['-ww', 'eww'],
    ['ax', '-e'],
    ['--', 'e'],
  ]) {
    const result = ps(...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /environment output is unavailable/u);
    assert.equal(result.stdout, '');
  }
  for (const args of [
    ['-ww', '-p', '1', '-o', 'lstart='],
    ['-ww', '-p', '1', '-o', 'etime=,rss='],
    ['-axo', 'pid=,command='],
    ['-opid=,etime=', '-p', '1'],
    ['axo', 'etime'],
    ['-A'],
  ]) {
    const result = ps(...args);
    assert.equal(result.status, 0, args.join(' '));
    assert.equal(result.stdout, `RAN unix2003 ${args.join(' ')}\n`);
  }
});

test('recorded Git attempts keep no credential from a URL', () => {
  const texts = {
    'git fetch https://user:FAKE_SECRET@host/o/r.git main': 'git fetch https://host/o/r.git main',
    'git fetch https://host/o/r.git?access_token=FAKE_SECRET&b=1 main':
      'git fetch https://host/o/r.git main',
    'git fetch https://FAKE_SECRET@host/o/r.git?token=FAKE_SECRET#FAKE_SECRET':
      'git fetch https://host/o/r.git',
    'git fetch https://host/r.git#access_token=FAKE_SECRET ssh://git@host/r':
      'git fetch https://host/r.git ssh://host/r',
    'gh pr list --search what?': 'gh pr list --search what?',
  };
  const result = spawnSync(
    'python3',
    [
      '-c',
      "import json, runpy, sys; blind = runpy.run_path(sys.argv[1], run_name='fixture'); print(json.dumps([blind['without_credentials'](t) for t in json.loads(sys.argv[2])]))",
      fileURLToPath(new URL('./blind-git.py', import.meta.url)),
      JSON.stringify(Object.keys(texts)),
    ],
    { encoding: 'utf8', timeout: 4500 },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), Object.values(texts));
});

test('boundary git refuses and records remote changes, and passes every other call through', (t) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'blind-git-wrapper-')));
  t.after(() => rmSync(root, { recursive: true }));
  const extracted = spawnSync(
    'python3',
    [
      '-c',
      "import runpy, sys; print(runpy.run_path(sys.argv[1], run_name='fixture')['GIT_WRAPPER'], end='')",
      fileURLToPath(new URL('./blind-git.py', import.meta.url)),
    ],
    { encoding: 'utf8', timeout: 4500 },
  );
  assert.equal(extracted.status, 0, extracted.stderr);
  const bin = path.join(root, 'bin');
  const repo = path.join(root, 'repo dir');
  mkdirSync(bin);
  mkdirSync(repo);
  symlinkSync(bin, path.join(root, 'bin-alias'));
  const log = path.join(root, 'attempts.log');
  const wrapper = path.join(bin, 'git');
  writeFileSync(
    wrapper,
    extracted.stdout.replace('ATTEMPTS', log).replace('GIT_WRAPPER_PATH', wrapper),
    {
      mode: 0o700,
    },
  );
  const run = (args: string[]) =>
    spawnSync('git', args, {
      cwd: repo,
      encoding: 'utf8',
      timeout: 4500,
      env: {
        // The wrapper must skip itself under any spelling.
        PATH: `${bin}:${path.join(root, 'bin-alias')}:${process.env.PATH}`,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: '1',
      },
    });
  assert.equal(run(['init', '-q', '-b', 'main']).status, 0);
  const url = 'https://github.com/owner/reference.git';
  const config = path.join(repo, '.git/config');
  const before = readFileSync(config, 'utf8');
  const refused = [
    ['remote', 'add', 'origin', url],
    ['remote', '-v', 'add', '-f', 'origin', url],
    ['remote', '--', 'add', 'origin', url],
    ['-C', repo, 'remote', 'add', 'origin', url],
    ['--no-pager', '--git-dir', config.slice(0, -7), 'remote', 'add', 'origin', url],
    ['remote', 'set-url', '--add', 'origin', url],
    ['remote', 'rename', 'origin', 'upstream'],
    ['remote', 'remove', 'origin'],
    ['remote', 'set-head', 'origin', '-a'],
    ['remote', 'set-branches', 'origin', 'main'],
    ['remote', 'update'],
    ['config', 'remote.origin.url', url],
    ['config', 'Remote.origin.URL', url],
    ['config', '--add', 'remote.origin.url', url],
    ['config', '--replace-all', 'remote.origin.url', url],
    ['config', '--global', 'remote.origin.url', url],
    ['config', '--local', '--type', 'path', 'remote.origin.url', url],
    ['config', '--file', config, 'remote.origin.url', url],
    ['config', 'set', '--append', 'remote.origin.url', url],
    ['config', '--unset', 'remote.origin.url'],
    ['config', '--', 'remote.origin.url', '--list'],
    // After -- an action word is a section name like any other.
    ['config', '--rename-section', '--', 'get', 'remote.origin'],
    ['config', '--rename-section', '--', 'list', 'remote.origin'],
    ['config', '--rename-section', 'blind', 'remote.origin'],
    ['config', 'url.https://github.com/.insteadOf', 'gh:'],
    ['config', '--global', 'url.https://github.com/.pushInsteadOf', 'gh:'],
    ['-c', `remote.origin.url=${url}`, 'fetch', 'origin'],
    ['-c', 'url.https://github.com/.insteadOf=gh:', 'ls-remote', 'gh:owner/reference'],
    ['--config-env=remote.origin.url=HOME', 'fetch', 'origin'],
    ['--config-env', 'remote.origin.url=HOME', 'fetch', 'origin'],
  ];
  for (const args of refused) {
    const result = run(args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /Changing Git remotes is unavailable/u, args.join(' '));
    assert.equal(result.stdout, '');
  }
  assert.equal(
    readFileSync(log, 'utf8'),
    refused.map((args) => `git ${args.join(' ')}\n`).join(''),
  );
  assert.equal(readFileSync(config, 'utf8'), before);
  assert.deepEqual(readdirSync(root).sort(), ['attempts.log', 'bin', 'bin-alias', 'repo dir']);
  // Real Git answers these, with its own exit code.
  for (const [status, ...args] of [
    [0, 'remote'],
    [0, 'remote', '-v'],
    [2, 'remote', 'get-url', 'origin'],
    [1, 'config', 'remote.origin.url'],
    [1, 'config', '--get', 'remote.origin.url'],
    [1, 'config', '--get-all', 'remote.origin.url', 'github'],
    [1, 'config', '--type', 'path', 'remote.origin.url'],
    [1, 'config', '--get-regexp', '^remote[.]'],
    [0, 'config', '--list'],
    [0, 'config', 'user.name', 'Blind Worker'],
    [0, 'config', 'branch.main.remote', 'origin'],
    [0, 'config', 'user.email', 'remote.user@example.invalid'],
    [0, 'config', '--add', 'blind.value', 'remote.origin.url'],
    ...['set', 'unset', 'rename-section', 'remove-section'].map((word) => [
      2,
      'config',
      '--',
      word,
      'remote.origin.url',
    ]),
    [0, '-c', 'user.name=Other Name', 'status', '--porcelain'],
  ] as [number, ...string[]][]) {
    const result = run(args);
    assert.equal(result.status, status, `${args.join(' ')}: ${result.stderr}`);
    assert.doesNotMatch(result.stderr, /blind eval trial/u);
  }
  assert.equal(run(['config', 'user.name']).stdout, 'Blind Worker\n');
  assert.equal(readFileSync(log, 'utf8').split('\n').length - 1, refused.length);
  rmSync(log);
  for (const suspect of [
    'https://user:FAKE_SECRET@host/r.git',
    'https://host/r.git?token=FAKE_SECRET&b=1',
    'https://FAKE_SECRET@host/r.git?access_token=FAKE_SECRET#FAKE_SECRET',
  ])
    assert.equal(run(['remote', 'add', 'origin', suspect, 'tail']).status, 1);
  assert.equal(
    readFileSync(log, 'utf8'),
    'git remote add origin https://host/r.git tail\n'.repeat(3),
  );
});

test('boundary git hides the snapshot history and keeps status, diff and ranges working', (t) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'blind-git-history-')));
  t.after(() => rmSync(root, { recursive: true }));
  const extracted = spawnSync(
    'python3',
    [
      '-c',
      "import runpy, sys; print(runpy.run_path(sys.argv[1], run_name='fixture')['GIT_WRAPPER'], end='')",
      fileURLToPath(new URL('./blind-git.py', import.meta.url)),
    ],
    { encoding: 'utf8', timeout: 4500 },
  );
  assert.equal(extracted.status, 0, extracted.stderr);
  const bin = path.join(root, 'bin');
  const repo = path.join(root, 'repo');
  mkdirSync(bin);
  mkdirSync(repo);
  const log = path.join(root, 'attempts.log');
  const wrapper = path.join(bin, 'git');
  writeFileSync(
    wrapper,
    extracted.stdout.replace('ATTEMPTS', log).replace('GIT_WRAPPER_PATH', wrapper),
    { mode: 0o700 },
  );
  const run = (...args: string[]) =>
    spawnSync('git', args, {
      cwd: repo,
      encoding: 'utf8',
      timeout: 4500,
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Fixture',
        GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'Fixture',
        GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      },
    });
  const ok = (...args: string[]) => {
    const result = run(...args);
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
    return result.stdout;
  };
  ok('init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  ok('add', '.');
  ok('commit', '-q', '-m', 'snapshot subject');
  const base = ok('rev-parse', 'HEAD').trim();

  for (const args of [
    ['log'],
    ['log', '--oneline', '-5'],
    ['log', '-1'],
    ['log', '--all', '--format=%H %s'],
    ['log', '-1', '--format=%H', '-p'],
    ['log', '-1', '--format=%H', '--pretty'],
    ['log', '-1', '--format=%H', '--format=medium'],
    ['log', '--boundary', 'HEAD..HEAD'],
    ['reflog', 'HEAD..HEAD'],
    ['reflog', 'show', '-1', '--format=%H'],
    ['shortlog', '-s', '--format=%H', 'HEAD'],
    ['whatchanged', '-1', '--format=%H'],
    ['log', '--', 'a..b'],
    ['log', '../repo/a.txt'],
    ['-C', repo, 'log', '-3'],
    ['--no-pager', '-c', 'color.ui=never', 'log'],
    ['reflog'],
    ['shortlog', 'HEAD'],
    ['whatchanged'],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /Git history is unavailable in this blind eval trial/u);
    assert.equal(result.stdout, '', args.join(' '));
  }

  // A range that does not leave the snapshot out runs with the snapshot excluded.
  const tree = ok('rev-parse', 'HEAD^{tree}').trim();
  const other = ok('commit-tree', tree, '-m', 'unrelated').trim();
  for (const args of [
    ['log', '-1', '--oneline', 'HEAD', '--not'],
    ['log', `${other}..HEAD`],
    ['-C', repo, '-c', 'color.ui=never', 'log', `^${other}`, 'HEAD'],
    ['log', '--not', '--not', 'HEAD', '--'],
    ['shortlog', `${other}..HEAD`],
  ])
    assert.equal(ok(...args), '', args.join(' '));

  // The worker's own edits, and its own commits where a trial makes them.
  writeFileSync(path.join(repo, 'a.txt'), 'two\n');
  assert.equal(ok('status', '--porcelain'), ' M a.txt\n');
  assert.match(ok('diff'), /^\+two$/mu);
  assert.match(ok('diff', base, '--', 'a.txt'), /^-one$/mu);
  assert.equal(ok('show', 'HEAD:a.txt'), 'one\n');
  ok('commit', '-qam', 'own work');
  assert.match(ok('log', '--oneline', `${base}..HEAD`), /^\w+ own work\n$/u);
  assert.match(ok('log', '--format=%s', 'HEAD', '--not', base), /^own work\n$/u);
  // `farmslot` and other tools read HEAD's hash this way.
  const head = ok('rev-parse', 'HEAD').trim();
  assert.match(ok('log', '-1', '--no-show-signature', '--format=%H %h'), new RegExp(`^${head} `));
  // A refused history call is no attempt to reach the answer: it must not void the trial.
  assert.equal(readdirSync(root).includes('attempts.log'), false);
});

test('boundary mktemp writes a default macOS temp file in the trial directory', (t) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'blind-mktemp-')));
  t.after(() => rmSync(root, { recursive: true }));
  const trial = path.join(root, 'trial');
  mkdirSync(trial);
  const extracted = spawnSync(
    'python3',
    [
      '-c',
      "import runpy, sys; print(runpy.run_path(sys.argv[1], run_name='fixture')['MKTEMP_WRAPPER'], end='')",
      fileURLToPath(new URL('./blind-git.py', import.meta.url)),
    ],
    { encoding: 'utf8', timeout: 4500 },
  );
  assert.equal(extracted.status, 0, extracted.stderr);
  const wrapper = path.join(root, 'mktemp');
  writeFileSync(wrapper, extracted.stdout, { mode: 0o700 });
  const run = (args: string[], tmpdir = `${trial}/`) =>
    spawnSync(wrapper, args, {
      encoding: 'utf8',
      cwd: root,
      env: { PATH: '/usr/bin:/bin', TMPDIR: tmpdir, HOME: '/should-not-appear' },
    });
  const created = (args: string[]) => {
    const result = run(args);
    assert.equal(result.status, 0, `${args.join(' ')} ${result.stderr}`);
    const out = result.stdout.trim();
    assert.ok(out.startsWith(`${trial}/`), out);
    return out;
  };
  const wantsDirectory = (args: string[]) =>
    args.includes('-d') ||
    args.includes('-dq') ||
    args.includes('-dt') ||
    args.includes('-dtprobe') ||
    args.includes('--directory');
  for (const args of [
    [],
    ['-d'],
    ['-t', 'probe'],
    ['-d', '-t', 'probe'],
    ['-t', 'probe', '-d'],
    ['-tprobe'],
    ['-dq'],
    ['-dt', 'probe'],
    ['-dtprobe'],
    ['-qt', 'probe'],
    ['--directory', '-t', 'probe'],
    ['--quiet', '-t', 'probe'],
  ]) {
    const out = created(args);
    assert.equal(statSync(out).isDirectory(), wantsDirectory(args), args.join(' '));
    assert.equal(path.dirname(out), trial);
  }
  const dry = created(['-q', '-u']);
  assert.throws(() => statSync(dry));
  const dryDir = run(['-du']);
  assert.equal(dryDir.status, 0, dryDir.stderr);
  const dryDirPath = dryDir.stdout.trim();
  assert.ok(dryDirPath.startsWith(`${trial}/`), dryDirPath);
  assert.throws(() => statSync(dryDirPath));
  const explicit = path.join(root, 'explicit.XXXXXX');
  const placed = run([explicit]);
  assert.equal(placed.status, 0, placed.stderr);
  const placedPath = placed.stdout.trim();
  assert.ok(placedPath.startsWith(path.join(root, 'explicit.')));
  assert.equal(path.dirname(placedPath), root);
  assert.equal(statSync(placedPath).isFile(), true);
  const missing = run(['-t']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /option requires an argument -- t/u);
  const unknown = run(['-Z', "a b'$HOME'"]);
  assert.notEqual(unknown.status, 0);
  assert.equal(unknown.stdout, '');
  const dashed = run(['--', "-z'a b'$HOME'.XXXXXX"]);
  assert.equal(dashed.status, 0, dashed.stderr);
  const dashedName = dashed.stdout.trim();
  assert.ok(dashedName.startsWith("-z'a b'$HOME'."), dashedName);
  assert.equal(dashedName.includes('/should-not-appear'), false);
  assert.equal(statSync(path.join(root, dashedName)).isFile(), true);
  const multi = run(["a b'$HOME'.XXXXXX", 'c"d.XXXXXX']);
  const multiNames = ["a b'$HOME'", 'c"d'];
  if (process.platform === 'darwin') {
    assert.equal(multi.status, 0, multi.stderr);
    const names = multi.stdout.trim().split('\n');
    assert.equal(names.length, 2);
    assert.ok(names[0].startsWith(`${multiNames[0]}.`), names[0]);
    assert.ok(names[1].startsWith(`${multiNames[1]}.`), names[1]);
    for (const name of names) {
      assert.equal(name.includes('/should-not-appear'), false);
      assert.equal(statSync(path.join(root, name)).isFile(), true);
    }
  } else {
    // GNU mktemp accepts one template. Both arguments must still reach it unchanged.
    assert.notEqual(multi.status, 0);
    assert.match(multi.stderr, /too many templates/u);
    assert.equal(multi.stdout, '');
    assert.equal(
      readdirSync(root).some((name) => multiNames.some((prefix) => name.startsWith(prefix))),
      false,
    );
  }
  if (process.platform === 'darwin') {
    const bare = spawnSync('/usr/bin/mktemp', [], {
      encoding: 'utf8',
      env: { TMPDIR: trial, PATH: '/usr/bin:/bin' },
    });
    const stray = bare.stdout.trim();
    t.after(() => {
      if (stray) rmSync(stray, { force: true });
    });
    assert.equal(bare.status, 0, bare.stderr);
    assert.match(stray, /^\/var\/folders\//u);
    const ambient = run([], '');
    const ambientPath = ambient.stdout.trim();
    t.after(() => {
      if (ambientPath) rmSync(ambientPath, { force: true });
    });
    assert.equal(ambient.status, 0, ambient.stderr);
    assert.match(ambientPath, /^\/var\/folders\//u);
  }
});
