import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  compareVersions,
  evaluateProjectRequires,
  evaluateProjectsReadiness,
  parseProjectRequires,
  type RequiresProbe,
  scaffoldRequiredFiles,
} from './pack-requires.js';

function probe(
  overrides: Partial<RequiresProbe> & { tools?: Record<string, string> },
): RequiresProbe {
  const tools = overrides.tools ?? {};
  return {
    env: overrides.env ?? {},
    homeDir: overrides.homeDir ?? '/home/me',
    exists: overrides.exists ?? (() => false),
    toolVersion: async (command) =>
      command in tools ? { found: true, output: tools[command] } : { found: false, output: '' },
  };
}

test('parseProjectRequires accepts the declared shape and treats absence as no requirements', () => {
  assert.deepEqual(parseProjectRequires(undefined), { requires: null, errors: [] });
  const requires = {
    tools: [
      {
        command: 'mm-harness',
        minVersion: '1.4.0',
        versionArgs: ['version'],
        install: 'npm i -g mm-harness',
      },
    ],
    env: [{ name: 'MM_SKILLS_DIR', scope: 'node', required: true, detect: ['~/dev/skills'] }],
    files: [{ path: 'fixtures/.env', sample: 'fixtures/.env.sample', secret: true }],
  };
  assert.deepEqual(parseProjectRequires(requires), { requires, errors: [] });
});

test('parseProjectRequires rejects malformed entries with field paths', () => {
  const { requires, errors } = parseProjectRequires({
    tools: [{ command: '', minVersion: 'latest' }],
    env: [{ name: 'BAD-NAME', scope: 'everywhere' }],
    files: [{ sample: 'x' }, 'fixtures/.env'],
    extra: [],
  });
  assert.equal(requires, null);
  assert.deepEqual(errors, [
    'requires.extra is not a supported field',
    'requires.tools[0].command must be a non-empty string',
    'requires.tools[0].minVersion must be a dotted numeric version such as 1.2.0',
    'requires.env[0].name must be an environment variable name',
    'requires.env[0].scope must be one of gateway, node, both',
    'requires.files[0].path must be a non-empty string',
    'requires.files[1] must be an object',
  ]);
  assert.deepEqual(parseProjectRequires({ tools: {} }).errors, ['requires.tools must be an array']);
});

test('compareVersions orders dotted numeric versions', () => {
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
  assert.equal(compareVersions('2.0', '2.0.0'), 0);
  assert.equal(compareVersions('0.9', '1'), -1);
});

test('evaluateProjectRequires grades tools, env and files with exact fixes', async () => {
  const readiness = await evaluateProjectRequires(
    'app-farm',
    '/farm/projects/app-farm',
    {
      tools: [
        { command: 'git' },
        { command: 'mm-harness', minVersion: '2.0.0', install: 'npm i -g mm-harness@2' },
        { command: 'old', minVersion: '3.0.0', install: 'brew upgrade old' },
        { command: 'odd', minVersion: '1.0.0' },
      ],
      env: [
        { name: 'SET_VAR' },
        { name: 'SKILLS', detect: ['/missing', '~/dev/skills'] },
        { name: 'TOKEN', hint: 'ask the team' },
        { name: 'OPTIONAL', required: false },
      ],
      files: [
        { path: 'fixtures/present.json' },
        { path: 'fixtures/.env', sample: 'fixtures/.env.sample', secret: true },
        { path: 'fixtures/none.json', sample: 'fixtures/none.sample' },
      ],
    },
    probe({
      tools: { git: 'git version 2.44.0', old: 'old 2.1.0', odd: 'odd (dev build)' },
      env: { SET_VAR: 'yes' },
      exists: (file) =>
        [
          '/home/me/dev/skills',
          '/farm/projects/app-farm/fixtures/present.json',
          '/farm/projects/app-farm/fixtures/.env.sample',
        ].includes(file),
    }),
  );
  const byName = Object.fromEntries(readiness.checks.map((check) => [check.name, check]));
  assert.equal(readiness.status, 'red');
  assert.equal(byName.git.status, 'green');
  assert.equal(byName['mm-harness'].status, 'red');
  assert.equal(byName['mm-harness'].fix, 'npm i -g mm-harness@2');
  assert.equal(byName.old.status, 'red');
  assert.match(byName.old.detail, /2\.1\.0 is older than required 3\.0\.0/);
  assert.equal(byName.odd.status, 'yellow');
  assert.equal(byName.SET_VAR.status, 'green');
  assert.equal(byName.SKILLS.status, 'yellow');
  assert.equal(byName.SKILLS.fix, 'export SKILLS=/home/me/dev/skills');
  assert.equal(byName.TOKEN.status, 'red');
  assert.equal(byName.TOKEN.hint, 'ask the team');
  assert.equal(byName.OPTIONAL.status, 'yellow');
  assert.equal(byName['fixtures/present.json'].status, 'green');
  assert.equal(byName['fixtures/.env'].status, 'yellow');
  assert.equal(
    byName['fixtures/.env'].fix,
    'cp -n /farm/projects/app-farm/fixtures/.env.sample /farm/projects/app-farm/fixtures/.env && chmod 600 /farm/projects/app-farm/fixtures/.env',
  );
  assert.equal(byName['fixtures/none.json'].status, 'red');
});

test('a set path variable that points nowhere is red', async () => {
  const readiness = await evaluateProjectRequires(
    'p',
    '/p',
    { env: [{ name: 'SKILLS', detect: ['~/skills'] }] },
    probe({ env: { SKILLS: '/gone' } }),
  );
  assert.equal(readiness.checks[0].status, 'red');
});

test('scaffoldRequiredFiles copies missing samples and never overwrites', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fs-requires-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'fixtures'));
  writeFileSync(path.join(dir, 'fixtures', '.env.sample'), 'TOKEN=changeme\n');
  writeFileSync(path.join(dir, 'fixtures', 'config.sample.json'), '{"sample":true}\n');
  writeFileSync(path.join(dir, 'fixtures', 'config.json'), '{"operator":true}\n');
  const requires = {
    files: [
      { path: 'fixtures/.env', sample: 'fixtures/.env.sample', secret: true },
      { path: 'fixtures/config.json', sample: 'fixtures/config.sample.json' },
      { path: 'fixtures/missing.json', sample: 'fixtures/missing.sample.json' },
      { path: 'fixtures/no-sample.json' },
    ],
  };
  const first = scaffoldRequiredFiles(dir, requires, '/home/me');
  assert.deepEqual(first.created, [path.join(dir, 'fixtures', '.env')]);
  assert.deepEqual(first.existing, [path.join(dir, 'fixtures', 'config.json')]);
  assert.equal(readFileSync(path.join(dir, 'fixtures', '.env'), 'utf8'), 'TOKEN=changeme\n');
  assert.equal(statSync(path.join(dir, 'fixtures', '.env')).mode & 0o777, 0o600);
  assert.equal(
    readFileSync(path.join(dir, 'fixtures', 'config.json'), 'utf8'),
    '{"operator":true}\n',
  );

  writeFileSync(path.join(dir, 'fixtures', '.env'), 'TOKEN=real\n');
  const second = scaffoldRequiredFiles(dir, requires, '/home/me');
  assert.deepEqual(second.created, []);
  assert.equal(readFileSync(path.join(dir, 'fixtures', '.env'), 'utf8'), 'TOKEN=real\n');
});

test('evaluateProjectsReadiness reports declaring projects and malformed requires', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fs-readiness-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name: string, config: unknown) => {
    mkdirSync(path.join(dir, name));
    writeFileSync(path.join(dir, name, 'project.json'), JSON.stringify(config));
  };
  write('plain-farm', { name: 'plain-farm' });
  write('tool-farm', { name: 'tool-farm', requires: { tools: [{ command: 'git' }] } });
  write('broken-farm', { name: 'broken-farm', requires: { tools: 'git' } });

  const report = await evaluateProjectsReadiness(
    dir,
    probe({ tools: { git: 'git version 2.44.0' } }),
  );
  assert.equal(report.status, 'red');
  assert.deepEqual(
    report.projects.map((project) => [project.project, project.status]),
    [
      ['broken-farm', 'red'],
      ['tool-farm', 'green'],
    ],
  );
  assert.deepEqual(report.summary, { green: 1, yellow: 0, red: 1 });
  assert.match(report.projects[0].checks[0].detail, /requires\.tools must be an array/);

  const only = await evaluateProjectsReadiness(dir, probe({ tools: { git: '2.44' } }), [
    'tool-farm',
  ]);
  assert.equal(only.status, 'green');
  assert.equal(
    (await evaluateProjectsReadiness(path.join(dir, 'absent'), probe({}))).projects.length,
    0,
  );
});
