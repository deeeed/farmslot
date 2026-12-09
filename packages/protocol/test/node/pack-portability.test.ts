import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs, { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  listPackOwnedEntries,
  listPackOwnedEntriesAsync,
  type PackGitRunner,
  packMachineNames,
  validatePackFilePortability,
  validatePackPortability,
  validatePackPortabilityAsync,
} from '../../src/node/pack-portability.js';

test('pack policy rejects private paths and fixed nodes with line and fix guidance', () => {
  for (const reference of [
    '~/xreview/bin/helper',
    '${HOME}/xreview/a',
    '~/dev/app',
    '$HOME/dev/app',
    '${HOME}/dev/app',
    '/Users/$USER/dev/app',
    '/Users/${USER}/dev/app',
    'PATH=/usr/bin:/Users/operator/bin',
    '>/Users/operator/output',
    '/Volumes/data/app',
    'slot-lock run',
    '/Users/operator/dev/app',
    'file:///Users/operator/dev/app.git',
    '/home/operator/app',
    '/var/root/app',
    'C:\\Users\\operator\\app',
    'ssh worker-a.local',
    '--machine worker-a',
    'HOST=worker-b',
  ]) {
    const errors = validatePackFilePortability('hooks/project.sh', `#!/bin/sh\n${reference}\n`, [
      'macpro',
      'worker-a',
      'worker-b',
    ]);
    assert.equal(errors.length, 1, reference);
    assert.match(errors[0], /^hooks\/project.sh:2: nonportable reference/);
    assert.match(errors[0], /pool\/slot \{\{placeholder\}\}/);
  }
});

test('portable pool placeholders and pack-relative hooks pass', () => {
  assert.deepEqual(
    validatePackFilePortability(
      'project.json',
      'node {{farmslot_dir}}/projects/example/scripts/project.mjs {{slot_id}}\n{{repo}}\n{{farmslot_dir}}/.config',
    ),
    [],
  );
});

test('pack scan checks templates, hooks, recipes and symlink targets, excluding binary and dependencies', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'portable-pack-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['templates', 'scripts', 'recipes', 'node_modules']) mkdirSync(join(root, dir));
  writeFileSync(join(root, 'templates/task.md'), 'Do work\n~/xreview/private\n');
  writeFileSync(join(root, 'scripts/hook.mjs'), "const repo='/Users/operator/repo'\n");
  writeFileSync(join(root, 'recipes/check.json'), '{"machine":"worker-box"}');
  writeFileSync(join(root, 'node_modules/ignored.js'), '/Users/operator/dependency');
  writeFileSync(join(root, 'image.png'), Buffer.from([0, 1, 2]));
  symlinkSync('/home/operator/private', join(root, 'private-link'));
  const errors = validatePackPortability(root);
  assert.equal(errors.length, 4);
  assert.ok(errors.some((e) => e.startsWith('templates/task.md:2:')));
  assert.ok(errors.some((e) => e.startsWith('scripts/hook.mjs:1:')));
  assert.ok(errors.some((e) => e.startsWith('recipes/check.json:1:')));
  assert.ok(errors.some((e) => e.startsWith('private-link:1:')));
});

test('pack scan excludes Git-ignored runtime data', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'portable-git-pack-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', root]);
  writeFileSync(join(root, '.gitignore'), 'tasks/\n');
  mkdirSync(join(root, 'tasks'));
  writeFileSync(join(root, 'tasks/report.md'), '/Users/operator/runtime');
  writeFileSync(
    join(root, 'project.json'),
    JSON.stringify({
      repo: '{{repo}}',
      qa: {
        default_profile: 'smoke',
        profiles: [{ id: 'smoke', title: 'Smoke', template_id: 'qa/default' }],
      },
    }),
  );
  assert.deepEqual(validatePackPortability(root), []);
});

test('guard instructions, model names and hosted URL paths remain portable', () => {
  assert.deepEqual(
    validatePackFilePortability(
      'task.md',
      'Strip `/Users/` paths. Use gpt-4o-mini and https://example.test/home/docs. Refer to domains/agentic.local/foo, CLAUDE.local.agent.md and skills.local.',
      ['mini'],
    ),
    [],
  );
});

test('ownership honors a parent index and switches to nested repositories', (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'pack-owner-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', parent]);
  const pack = join(parent, 'pack');
  mkdirSync(pack);
  writeFileSync(join(pack, '.gitignore'), 'tasks/\n');
  mkdirSync(join(pack, 'tasks'));
  writeFileSync(join(pack, 'tasks/report.md'), '/Users/operator/runtime');
  writeFileSync(join(pack, 'task.md'), 'portable {{repo}}');
  assert.deepEqual(validatePackPortability(pack), []);
  const child = join(pack, 'child');
  execFileSync('git', ['init', '--quiet', child]);
  writeFileSync(join(child, 'hook.sh'), 'ssh worker-box.local');
  execFileSync('git', ['-C', child, 'add', 'hook.sh']);
  execFileSync('git', [
    '-C',
    child,
    '-c',
    'commit.gpgsign=false',
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'test: fixture',
  ]);
  execFileSync('git', ['-C', parent, 'add', 'pack/child']);
  assert.ok(validatePackPortability(pack).some((e) => e.startsWith('child/hook.sh:1:')));
});

test('standalone project packs skip runtime tasks while retaining templates', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pack-standalone-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'tasks'));
  writeFileSync(join(root, 'tasks/report.md'), '/Users/operator/runtime');
  mkdirSync(join(root, 'templates'));
  writeFileSync(join(root, 'templates/task.md'), '{{repo}}');
  assert.deepEqual(validatePackPortability(root), []);
});

test('ordinary SSH options and URL hosts reject foreign nodes while relative namespaces pass', () => {
  for (const command of [
    'ssh -o BatchMode=yes old-worker.local true',
    "ssh -p 22 'user@old-worker.local' true",
    'ssh://git@old-worker.local/repo.git',
    'scp -i ./key file.txt user@old-worker.local:/tmp/file',
    'rsync -av ./data user@old-worker.local:/data',
  ]) {
    assert.equal(validatePackFilePortability('hooks.sh', command).length, 1, command);
  }
  for (const command of [
    'ssh example.com cat skills.local/file.md',
    'scp skills.local/file.md example.com:/tmp/file',
    'node skills.local/script.mjs',
  ])
    assert.deepEqual(validatePackFilePortability('hooks.sh', command), [], command);
});

test('pack pool identities skip malformed JSON without echoing its contents', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'portable-pool-reader-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'invalid.json'), '{"secret":"fixture-private",');
  writeFileSync(
    join(root, 'configured.json'),
    JSON.stringify({ machine: 'registered', host: 'registered.local', slots: [] }),
  );
  writeFileSync(
    join(root, 'loopback.json'),
    JSON.stringify({ machine: 'loopback-worker', host: '127.0.1.1', slots: [] }),
  );
  writeFileSync(
    join(root, 'uppercase.json'),
    JSON.stringify({ machine: 'other-worker', host: 'LOCALHOST', slots: [] }),
  );
  assert.deepEqual(packMachineNames(root), [
    'registered',
    'registered.local',
    'loopback-worker',
    'other-worker',
  ]);
});

test('ordinary pool hostnames do not turn branch, mode or tool names into fixed selectors', () => {
  const names = ['main', 'dev', 'node'];
  assert.deepEqual(
    validatePackFilePortability(
      'config.json',
      '{"default_branch":"main","mode":"dev","command":"node script.js"}',
      names,
    ),
    [],
  );
  for (const value of [
    'ssh -o BatchMode=yes node true',
    '--machine dev',
    'HOST=main',
    '{"allowedMachines":["dev"]}',
  ])
    assert.equal(validatePackFilePortability('config.json', value, names).length, 1, value);
});

test('control tests remain pack-owned without treating their invalid inputs as runtime references', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'portable-control-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'tests'));
  writeFileSync(
    join(root, 'tests/portability.test.mjs'),
    "const badInput = '/Users/operator/app';",
  );
  assert.ok(listPackOwnedEntries(root).some((entry) => entry.rel === 'tests/portability.test.mjs'));
  assert.deepEqual(validatePackPortability(root), []);
  writeFileSync(join(root, 'tests/setup.sh'), 'cd /Users/operator/app');
  assert.equal(validatePackPortability(root).length, 1);
  writeFileSync(join(root, 'worker.test.md'), 'cd /Users/operator/app');
  assert.equal(validatePackPortability(root).length, 2);
});

test('copied packs honor their own ignore rules under an ignoring parent repository', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'portable-installed-pack-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', root]);
  writeFileSync(join(root, '.gitignore'), 'projects/\n');
  const pack = join(root, 'projects/example');
  mkdirSync(pack, { recursive: true });
  writeFileSync(join(pack, '.gitignore'), 'operator.private\n');
  writeFileSync(join(pack, 'operator.private'), '/Users/operator/restored-fixture');
  writeFileSync(
    join(pack, 'project.json'),
    JSON.stringify({
      repo: '{{repo}}',
      qa: {
        default_profile: 'smoke',
        profiles: [{ id: 'smoke', title: 'Smoke', template_id: 'qa/default' }],
      },
    }),
  );
  assert.deepEqual(validatePackPortability(pack), []);
  assert.ok(!listPackOwnedEntries(pack).some((entry) => entry.rel === 'operator.private'));
  writeFileSync(join(pack, 'hook.sh'), 'cd /Users/operator/app');
  assert.equal(validatePackPortability(pack).length, 1);
});

test('the asynchronous scan finds what the synchronous scan finds, through the given git runner', async (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'pack-async-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const calls: string[][] = [];
  const git: PackGitRunner = (args) =>
    new Promise((resolve) => {
      calls.push(args);
      execFile('git', args, { encoding: 'buffer' }, (error, stdout) => {
        // Test runner: report the exit status as spawnSync does.
        resolve({
          status: !error ? 0 : typeof error.code === 'number' ? error.code : null,
          stdout,
        });
      });
    });
  // A standalone pack (copied-pack scan), a pack under an ignoring parent repository,
  // and a pack indexed by its parent repository.
  const standalone = join(parent, 'standalone');
  mkdirSync(join(standalone, 'tasks'), { recursive: true });
  writeFileSync(join(standalone, 'tasks/report.md'), '/Users/operator/runtime');
  writeFileSync(join(standalone, 'hook.sh'), 'cd /Users/operator/app');
  symlinkSync('/home/operator/private', join(standalone, 'private-link'));
  const repo = join(parent, 'repo');
  execFileSync('git', ['init', '--quiet', repo]);
  writeFileSync(join(repo, '.gitignore'), 'ignored/\n');
  const ignored = join(repo, 'ignored');
  mkdirSync(ignored);
  writeFileSync(join(ignored, '.gitignore'), 'operator.private\n');
  writeFileSync(join(ignored, 'operator.private'), '/Users/operator/private');
  writeFileSync(join(ignored, 'task.md'), 'ssh worker-box.local');
  const indexed = join(repo, 'indexed');
  mkdirSync(indexed);
  writeFileSync(join(indexed, 'template.md'), '{{repo}}\n~/xreview/tool');
  // The asynchronous scan reads paths, files and links, and removes its temporary repository,
  // without a synchronous file system call.
  const blocking: string[] = [];
  let watching = false;
  for (const name of ['openSync', 'readFileSync', 'lstatSync', 'readlinkSync', 'rmSync'] as const) {
    const original = fs[name] as (...args: unknown[]) => unknown;
    t.mock.method(fs, name, (...args: unknown[]) => {
      if (watching) blocking.push(name);
      return original(...args);
    });
  }
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const watched = async <T>(run: () => Promise<T>): Promise<T> => {
    watching = true;
    try {
      return await run();
    } finally {
      watching = false;
    }
  };
  // The hook and the dangling link in the standalone pack; one file in each other pack.
  for (const [pack, expected] of [
    [standalone, 2],
    [ignored, 1],
    [indexed, 1],
  ] as const) {
    calls.length = 0;
    const entries = await watched(() => listPackOwnedEntriesAsync(pack, git));
    assert.deepEqual(entries, listPackOwnedEntries(pack));
    // Both drivers validate their entries with the same function.
    const errors = await watched(() => validatePackPortabilityAsync(pack, 'projects/p', [], git));
    assert.equal(errors.length, expected, pack);
    for (const error of errors)
      assert.match(error, /^projects\/p\/[^:]+:\d+: nonportable reference/);
    assert.ok(calls.length > 0, 'git ran through the runner');
  }
  assert.deepEqual(blocking, [], 'no synchronous file system call');
  await assert.rejects(
    validatePackPortabilityAsync(standalone, '', [], () => Promise.reject(new Error('git gone'))),
    /git gone/,
  );
});

/** `git` without blocking, reporting the exit status as spawnSync does. */
const runGit: PackGitRunner = (args) =>
  new Promise((resolve) => {
    execFile('git', args, { encoding: 'buffer' }, (error, stdout) => {
      resolve({ status: !error ? 0 : typeof error.code === 'number' ? error.code : null, stdout });
    });
  });

test('a failed removal of the temporary repository rejects the scan, never unhandled', async (t) => {
  // A standalone pack: its ownership scan uses a temporary repository.
  const pack = mkdtempSync(join(tmpdir(), 'pack-rm-'));
  writeFileSync(join(pack, 'task.md'), '{{repo}}');
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  const removals: string[] = [];
  t.mock.method(fs.promises, 'rm', async (dir: unknown) => {
    removals.push(String(dir));
    throw new Error('rm failed');
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    process.off('unhandledRejection', onUnhandled);
    for (const dir of [pack, ...removals]) rmSync(dir, { recursive: true, force: true });
  });
  await assert.rejects(validatePackPortabilityAsync(pack, '', [], runGit), /rm failed/);
  // A rejection nothing awaits surfaces within a few turns.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(removals.length, 1);
  assert.deepEqual(unhandled, [], 'no unhandled rejection');
});

test('of two unreadable files the asynchronous scan reports the earlier one', async (t) => {
  const pack = mkdtempSync(join(tmpdir(), 'pack-read-order-'));
  writeFileSync(join(pack, 'a.md'), 'first');
  writeFileSync(join(pack, 'b.md'), 'second');
  const readFile = fs.promises.readFile;
  // The later file fails first in time.
  t.mock.method(fs.promises, 'readFile', async (file: Parameters<typeof readFile>[0]) => {
    const name = String(file).split('/').at(-1);
    if (name === 'a.md') {
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error('a.md unreadable');
    }
    if (name === 'b.md') throw new Error('b.md unreadable');
    return readFile(file);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(pack, { recursive: true, force: true });
  });
  await assert.rejects(listPackOwnedEntriesAsync(pack, runGit), /a\.md unreadable/);
});

test('project packs require a valid farm-owned QA preset with a fix hint', () => {
  const qa = {
    default_profile: 'smoke',
    profiles: [{ id: 'smoke', title: 'Smoke', template_id: 'qa/default' }],
  };
  const file = 'projects/example-farm/project.json';
  assert.deepEqual(validatePackFilePortability(file, JSON.stringify({ qa })), []);
  for (const value of [
    undefined,
    null,
    {},
    { ...qa, profiles: [] },
    { ...qa, default_profile: 'unknown' },
  ]) {
    const errors = validatePackFilePortability(file, JSON.stringify({ qa: value }));
    assert.equal(errors.length, 1);
    assert.match(errors[0], /project.json:1: (missing required|invalid) qa flow/);
    assert.match(errors[0], /configure qa.profiles/);
  }
  assert.deepEqual(
    validatePackFilePortability(file, JSON.stringify({ qa: { profiles: qa.profiles } })),
    [],
  );
  assert.deepEqual(validatePackFilePortability('recipes/fixture.json', '{}'), []);
});

test('documentation and HTML files stay pack-owned without triggering nonportable errors', (t) => {
  const sample = 'Example checkout: ~/example/app or /Users/operator/dev\nssh worker.local\n';
  for (const docFile of [
    'README.md',
    'CHANGELOG.md',
    'CONTRIBUTING.md',
    'LICENSE.md',
    'docs/guide.md',
    'docs/guide.html',
    'docs/design/architecture.html',
    'projects/demo/README.md',
    'projects/demo/CHANGELOG.md',
    'projects/demo/docs/guide.md',
    'projects/demo/docs/guide.html',
    'setup-ui/public/index.html',
  ]) {
    assert.deepEqual(validatePackFilePortability(docFile, sample, ['worker']), [], docFile);
  }

  for (const runtimeFile of [
    'pack.json',
    'projects/demo/project.json',
    'docs/projects/demo/project.json',
    'projects/demo/setup/init.sh',
    'projects/demo/templates/task.md',
    'projects/demo/templates/README.md',
    'projects/demo/templates/docs/prompt.md',
    'projects/demo/templates/preview.html',
    'projects/demo/fixtures/agent.md',
    'projects/demo/fixtures/README.md',
    'projects/demo/fixtures/index.html',
    'projects/demo/.execution-template-catalog/abc/qa/README.md',
    'scripts/security.sh',
    'docs/run.sh',
  ]) {
    const body = runtimeFile.endsWith('.json')
      ? JSON.stringify({
          cmd: '~/example/app',
          qa: {
            default_profile: 'smoke',
            profiles: [{ id: 'smoke', title: 'Smoke', template_id: 'qa/default' }],
          },
        })
      : 'cd ~/example/app\n';
    const errors = validatePackFilePortability(runtimeFile, body);
    assert.equal(errors.length, 1, runtimeFile);
    assert.match(
      errors[0],
      new RegExp(`^${runtimeFile.replaceAll('.', '\\.')}:1: nonportable reference`),
    );
  }

  // Symlinks targeting private paths are still rejected even when named like documentation.
  const root = mkdtempSync(join(tmpdir(), 'portable-doc-link-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'README.md'), sample);
  writeFileSync(join(root, 'docs/guide.md'), sample);
  writeFileSync(join(root, 'docs/guide.html'), `<p>${sample}</p>`);
  assert.ok(listPackOwnedEntries(root).some((entry) => entry.rel === 'README.md'));
  assert.ok(listPackOwnedEntries(root).some((entry) => entry.rel === 'docs/guide.html'));
  assert.deepEqual(validatePackPortability(root), []);

  symlinkSync('/Users/operator/private-doc', join(root, 'docs/escape.md'));
  const linkErrors = validatePackPortability(root);
  assert.equal(linkErrors.length, 1);
  assert.match(linkErrors[0], /^docs\/escape\.md:1: nonportable reference/);
});

test('multi-project pack repos validate pack manifest, projects and hook scripts while ignoring docs and unreferenced UI helpers', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'portable-pack-scope-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'projects/demo');
  for (const dir of [
    join(root, 'docs/design'),
    join(root, 'setup-ui/public'),
    join(root, 'scripts'),
    join(root, 'hooks'),
    join(project, 'setup'),
    join(project, 'templates'),
    join(project, 'fixtures'),
    join(project, 'docs'),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  const qa = {
    default_profile: 'smoke',
    profiles: [{ id: 'smoke', title: 'Smoke', template_id: 'qa/default' }],
  };
  writeFileSync(
    join(root, 'pack.json'),
    JSON.stringify(
      {
        name: 'demo-pack',
        projects: [{ dir: 'projects/demo', platform: 'cli', slots: 1 }],
        hooks: {
          pre_add: 'bash ./hooks/pre-add.sh',
          smoke: 'bash scripts/smoke.sh',
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(join(root, 'README.md'), 'Clone to ~/example/demo\n');
  writeFileSync(join(root, 'CHANGELOG.md'), '- Document ~/example/demo workflow\n');
  writeFileSync(join(root, 'docs/guide.md'), 'Run from ~/example/demo\n');
  writeFileSync(join(root, 'docs/design/guide.html'), '<code>~/example/demo</code>\n');
  writeFileSync(join(root, 'setup-ui/plan.mjs'), "export const hint = '~/example/demo';\n");
  writeFileSync(join(root, 'setup-ui/public/index.html'), '<input placeholder="~/example/demo">\n');
  writeFileSync(join(root, 'setup-ui/public/app.js'), "const placeholder = '~/example/demo';\n");
  writeFileSync(join(root, 'scripts/local-reset.sh'), '#!/bin/sh\necho ~/example/workspace\n');
  writeFileSync(join(root, 'hooks/pre-add.sh'), '#!/bin/sh\necho "$FARMSLOT_WORKSPACE"\n');
  writeFileSync(join(root, 'scripts/smoke.sh'), '#!/bin/sh\necho ok\n');
  writeFileSync(join(project, 'project.json'), JSON.stringify({ name: 'demo', qa }));
  writeFileSync(join(project, 'setup/init.sh'), '#!/bin/sh\necho "{{repo}}"\n');
  writeFileSync(join(project, 'templates/task.md'), 'Work in {{repo}}\n');
  writeFileSync(join(project, 'fixtures/agent.md'), 'Use {{runtime_dir}}\n');
  writeFileSync(join(project, 'README.md'), 'Local path example: ~/example/demo\n');
  writeFileSync(join(project, 'docs/guide.md'), 'Example: /Users/operator/demo\n');
  writeFileSync(join(project, 'docs/guide.html'), '<p>~/example/demo</p>\n');

  assert.deepEqual(validatePackPortability(root), []);

  // Hardcoded home paths in executable pack config, project files, templates or hook scripts still fail.
  writeFileSync(join(project, 'setup/init.sh'), '#!/bin/sh\ncd /Users/operator/demo\n');
  writeFileSync(join(root, 'hooks/pre-add.sh'), '#!/bin/sh\ncd ~/example/private\n');
  writeFileSync(join(project, 'templates/task.md'), 'Inspect ~/example/private\n');
  const errors = validatePackPortability(root);
  assert.equal(errors.length, 3);
  assert.ok(errors.some((e) => e.startsWith('hooks/pre-add.sh:2: nonportable reference')));
  assert.ok(
    errors.some((e) => e.startsWith('projects/demo/setup/init.sh:2: nonportable reference')),
  );
  assert.ok(
    errors.some((e) => e.startsWith('projects/demo/templates/task.md:1: nonportable reference')),
  );

  // A hook script placed under docs/ and explicitly executed by pack.json is still validated.
  writeFileSync(join(project, 'setup/init.sh'), '#!/bin/sh\necho ok\n');
  writeFileSync(join(root, 'hooks/pre-add.sh'), '#!/bin/sh\necho ok\n');
  writeFileSync(join(project, 'templates/task.md'), 'Work in {{repo}}\n');
  writeFileSync(join(root, 'docs/run.sh'), '#!/bin/sh\ncd /Users/operator/demo\n');
  writeFileSync(
    join(root, 'pack.json'),
    JSON.stringify({
      name: 'demo-pack',
      projects: [{ dir: 'projects/demo', platform: 'cli', slots: 1 }],
      hooks: { pre_add: 'bash docs/run.sh' },
    }),
  );
  const docHookErrors = validatePackPortability(root);
  assert.equal(docHookErrors.length, 1);
  assert.match(docHookErrors[0], /^docs\/run\.sh:2: nonportable reference/);

  // Nonportable references inside pack.json itself still fail.
  writeFileSync(
    join(root, 'pack.json'),
    JSON.stringify({
      name: 'demo-pack',
      projects: [{ dir: 'projects/demo', platform: 'cli', slots: 1, repo_url: '~/example/repo' }],
    }),
  );
  const manifestErrors = validatePackPortability(root);
  assert.equal(manifestErrors.length, 1);
  assert.match(manifestErrors[0], /^pack\.json:1: nonportable reference/);

  // Quoted hook scripts with spaces and transitive helper scripts called by hooks are still validated.
  writeFileSync(join(root, 'hooks/seed repo.sh'), '#!/bin/sh\ncd /Users/operator/repo\n');
  writeFileSync(
    join(root, 'hooks/sync.sh'),
    '#!/bin/sh\nbash "$(cd "$(dirname "$0")" && pwd)/helper.sh"\n',
  );
  writeFileSync(join(root, 'hooks/helper.sh'), '#!/bin/sh\ncd ~/example/private\n');
  writeFileSync(
    join(root, 'pack.json'),
    JSON.stringify({
      name: 'demo-pack',
      projects: [{ dir: 'projects/demo', platform: 'cli', slots: 1 }],
      hooks: {
        pre_add: 'bash "hooks/seed repo.sh"',
        sync: 'bash hooks/sync.sh',
      },
    }),
  );
  const hookDepErrors = validatePackPortability(root);
  assert.equal(hookDepErrors.length, 2);
  assert.ok(hookDepErrors.some((e) => e.startsWith('hooks/seed repo.sh:2: nonportable reference')));
  assert.ok(hookDepErrors.some((e) => e.startsWith('hooks/helper.sh:2: nonportable reference')));

  // A diagnostic prefix such as `docs` never suppresses validation of runtime pack entries.
  const prefixed = validatePackPortability(project, 'docs');
  assert.deepEqual(prefixed, []);
  writeFileSync(join(project, 'setup/init.sh'), '#!/bin/sh\ncd /Users/operator/demo\n');
  const prefixedErrors = validatePackPortability(project, 'docs');
  assert.equal(prefixedErrors.length, 1);
  assert.match(prefixedErrors[0], /^docs\/setup\/init\.sh:2: nonportable reference/);

  // Hooks that change directory, run pack-root or symlinked helpers, execute doc-named scripts,
  // or merely print doc paths stay accurate.
  rmSync(join(root, 'hooks/seed repo.sh'));
  rmSync(join(root, 'hooks/helper.sh'));
  writeFileSync(join(project, 'setup/init.sh'), '#!/bin/sh\necho ok\n');
  writeFileSync(join(root, 'scripts/seed-via-cd.sh'), '#!/bin/sh\ncd /Users/operator/seed\n');
  writeFileSync(join(root, 'scripts/symlinked-target.sh'), '#!/bin/sh\ncd ~/example/linked\n');
  writeFileSync(
    join(root, 'scripts/root-helper.sh'),
    '#!/bin/sh\ncd /Users/operator/root-helper\n',
  );
  writeFileSync(join(root, 'hooks/invoke-root.sh'), '#!/bin/sh\nbash scripts/root-helper.sh\n');
  writeFileSync(join(root, 'docs/setup.txt'), '#!/bin/sh\ncd ~/example/doc-hook\n');
  symlinkSync('../scripts/symlinked-target.sh', join(root, 'hooks/linked-hook.sh'));
  symlinkSync('scripts', join(root, 'linked-scripts'));
  writeFileSync(join(root, 'scripts/via-dir-link.sh'), '#!/bin/sh\ncd ~/example/dir-link\n');
  writeFileSync(
    join(root, 'pack.json'),
    JSON.stringify({
      name: 'demo-pack',
      projects: [{ dir: 'projects/demo', platform: 'cli', slots: 1 }],
      hooks: {
        pre_add: 'cd hooks && bash ../scripts/seed-via-cd.sh && bash docs/setup.txt',
        post_add: 'bash hooks/linked-hook.sh && bash hooks/invoke-root.sh',
        sync: 'bash linked-scripts/via-dir-link.sh',
        smoke: 'echo "docs/guide.md is optional"',
      },
    }),
  );
  const edgeHookErrors = validatePackPortability(root);
  assert.equal(edgeHookErrors.length, 5);
  assert.ok(
    edgeHookErrors.some((e) => e.startsWith('scripts/seed-via-cd.sh:2: nonportable reference')),
  );
  assert.ok(
    edgeHookErrors.some((e) =>
      e.startsWith('scripts/symlinked-target.sh:2: nonportable reference'),
    ),
  );
  assert.ok(
    edgeHookErrors.some((e) => e.startsWith('scripts/root-helper.sh:2: nonportable reference')),
  );
  assert.ok(
    edgeHookErrors.some((e) => e.startsWith('scripts/via-dir-link.sh:2: nonportable reference')),
  );
  assert.ok(edgeHookErrors.some((e) => e.startsWith('docs/setup.txt:2: nonportable reference')));

  // A standalone project root with both project.json and pack.json still validates project.json.
  const standaloneWithManifest = mkdtempSync(join(tmpdir(), 'portable-standalone-manifest-'));
  t.after(() => rmSync(standaloneWithManifest, { recursive: true, force: true }));
  writeFileSync(join(standaloneWithManifest, 'pack.json'), JSON.stringify({ projects: [] }));
  writeFileSync(join(standaloneWithManifest, 'project.json'), JSON.stringify({ name: 'demo' }));
  const standaloneErrors = validatePackPortability(standaloneWithManifest);
  assert.equal(standaloneErrors.length, 1);
  assert.match(standaloneErrors[0], /^project\.json:1: missing required qa flow/);

  // A template catalog declared under docs/ by project.json and template-selected debrief prompts
  // under docs/ are both still validated.
  const declaredDocs = mkdtempSync(join(tmpdir(), 'portable-declared-docs-'));
  t.after(() => rmSync(declaredDocs, { recursive: true, force: true }));
  mkdirSync(join(declaredDocs, 'docs/checklists'), { recursive: true });
  writeFileSync(
    join(declaredDocs, 'project.json'),
    JSON.stringify({
      name: 'demo',
      qa,
      execution_templates: {
        sources: [{ id: 'docs', kind: 'workspace', root: { projectPath: 'docs/checklists' } }],
      },
    }),
  );
  writeFileSync(join(declaredDocs, 'docs/guide.md'), 'See ~/example/demo\n');
  writeFileSync(join(declaredDocs, 'docs/debrief.md'), 'Summarize ~/example/private\n');
  writeFileSync(
    join(declaredDocs, 'docs/checklists/qa.md'),
    '\uFEFF---\n  debriefPromptFile: docs/debrief.md\n---\nRun ~/example/private\n',
  );
  const declaredErrors = validatePackPortability(declaredDocs);
  assert.equal(declaredErrors.length, 2);
  assert.ok(
    declaredErrors.some((e) => e.startsWith('docs/checklists/qa.md:4: nonportable reference')),
  );
  assert.ok(declaredErrors.some((e) => e.startsWith('docs/debrief.md:1: nonportable reference')));
});
