import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { RawProjectJson, SlotVars } from './config.js';
import { stageFixtures } from './fixture-staging.js';

const SLOT: SlotVars = {
  ...{ slotId: 'demo-1', machine: 'demo', host: 'demo.invalid', sshUser: 'x', osType: 'linux' },
  ...{ sshTarget: 'x@demo.invalid', platform: 'cli', projectName: 'demo', session: 'demo-1' },
  ...{ claudePath: '', codexPath: '', opencodePath: '', cursorPath: '', grokPath: '' },
  ...{ dispatchCmd: '', recycleCmd: '', repo: '/slot/repo', remoteRepo: '/slot/repo' },
  ...{ slotMode: 'dispatch', slotEnabled: true, resourceVars: {} },
};

function pack(t: { after(fn: () => void): void }, files: readonly string[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-staging-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixtures = path.join(root, 'fixtures');
  for (const file of files) {
    fs.mkdirSync(path.join(fixtures, 'kit', path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(fixtures, 'kit', file), `${file} on {{slot_id}}\n`);
  }
  let run = 0;
  const stage = async (fixtureConfig: RawProjectJson['fixtures']) => {
    const directory = path.join(root, `stage-${++run}`);
    fs.mkdirSync(directory);
    return stageFixtures({
      slotVars: SLOT,
      projectVars: {
        projectName: 'demo',
        projectConfig: path.join(root, 'project.json'),
        projectFixturesDir: fixtures,
        projectTemplatesDir: path.join(root, 'templates'),
        projectJson: { name: 'demo', fixtures: fixtureConfig },
        runtimeDir: '.agent',
        artifactDir: '.task',
      },
      selectionVars: {},
      stage: directory,
    });
  };
  return { root, kit: path.join(fixtures, 'kit'), stage };
}

const FILES = [
  ...['a.log', 'keep.md', 'cache/x.md', 'deep/a.log', 'deep/cache/y.md', 'deep/cache.md'],
  ...['deep/er/one.tmp', 'deep/er/two1.tmp', 'node.test/x', 'nodeXtest/x', 'b1', 'b2', 'bx'],
];

test('a directory fixture leaves out what rsync --exclude leaves out', async (t) => {
  const { root, kit, stage } = pack(t, FILES);
  for (const [index, exclude] of [
    ['*.log'],
    ['/a.log'],
    ['cache/'],
    ['cache'],
    ['deep/cache'],
    ['/deep/*.log', 'two?.tmp'],
    ['deep/**/one.tmp'],
    ['node.test', 'b[12]'],
    ['b[!12]'],
  ].entries()) {
    const target = path.join(root, `rsync-${index}`);
    const flags = exclude.map((pattern) => `--exclude=${pattern}`);
    execFileSync('rsync', ['-a', ...flags, `${kit}/`, `${target}/`]);
    const { entries } = await stage({ directories: [{ src: 'kit', dst: '.agent/kit', exclude }] });
    assert.deepEqual(
      entries.map(({ dst }) => dst).sort(),
      ['', ...(fs.readdirSync(target, { recursive: true }) as string[]).map((name) => `/${name}`)]
        .map((name) => `.agent/kit${name}`)
        .sort(),
      exclude.join(' '),
    );
  }
});

test('a copied directory keeps its mode and stays open to its owner', async (t) => {
  const { kit, stage } = pack(t, ['private/a.md', 'closed/b.md']);
  fs.chmodSync(path.join(kit, 'private'), 0o700);
  fs.chmodSync(path.join(kit, 'closed'), 0o555);
  const { entries } = await stage({ directories: [{ src: 'kit', dst: 'kit' }] });
  fs.chmodSync(path.join(kit, 'closed'), 0o755);
  const modes = (dst: string) => {
    const { staged, mode } = entries.find((entry) => entry.dst === dst)!;
    return [mode, fs.statSync(staged).mode & 0o777];
  };
  assert.deepEqual(modes('kit/private'), [0o700, 0o700]);
  assert.deepEqual(modes('kit/closed'), [0o555, 0o755]);
});

test('directory entries come before templates, and both are rendered for the slot', async (t) => {
  const { stage } = pack(t, ['a.md', 'b.md']);
  const { entries, directories } = await stage({
    templates: [{ src: 'kit/b.md', dst: '.agent/kit/a.md' }],
    directories: [{ src: 'kit', dst: '.agent/kit/' }],
  });
  assert.deepEqual(
    entries.map(({ kind }) => kind),
    ['directory', 'directory', 'directory', 'template'],
  );
  assert.equal(directories.length, 1);
  assert.equal(fs.readFileSync(entries.at(-1)!.staged, 'utf8'), 'b.md on demo-1\n');
  const copied = entries.find(({ dst }) => dst.endsWith('kit/b.md'));
  assert.equal(fs.readFileSync(copied!.staged, 'utf8'), 'b.md on demo-1\n');
});

test('a directory fixture may not leave the checkout', async (t) => {
  const { stage } = pack(t, ['a.md']);
  await assert.rejects(stage({ directories: [{ src: 'kit', dst: '../outside' }] }), /outside/u);
});
