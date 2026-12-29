// Opt-in: a review trial's checkout holds no installed skill, in a real blind capsule, and restore
// returns the slot's own.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { type BlindGitAction, type BlindGitSpec, buildBlindGitCommand } from './blind-git.js';
import {
  DEFAULT_BLIND_KEEP_IGNORED,
  reinstalledSkillParking,
  wholeParking,
} from './ignored-parking.js';

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

const git = (repo: string, ...args: string[]) =>
  execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();

const command = (action: BlindGitAction, spec: BlindGitSpec) =>
  JSON.parse(
    execFileSync('bash', ['-c', buildBlindGitCommand(action, spec)], {
      env,
      encoding: 'utf8',
      timeout: 60_000,
    }),
  );

for (const review of [true, false])
  test(`agent skills ${review ? 'leave a review trial and return' : 'stay in any other trial'}`, (t) => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'blind-skills-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const repo = path.join(root, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    const write = (name: string, text: string) => {
      mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
      writeFileSync(path.join(repo, name), text);
    };
    // Tracked beside an installed rule, as in Mobile; without a review, a mixed folder keeps nothing.
    const tracked = review ? '.cursor/rules/team.mdc' : 'docs/team.mdc';
    write(tracked, 'team rule\n');
    write('.gitignore', 'mms-*\n.skills*\n');
    git(repo, 'add', '-A');
    git(
      repo,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'base',
    );
    const spec: BlindGitSpec = {
      slotId: 'skills-fixture',
      slotEpoch: 1,
      repo,
      capsule: path.join(root, '.farmslot-blind-evals/skills-fixture/trial-1'),
      runId: 'trial',
      branch: 'eval/trial',
      baseSha: git(repo, 'rev-parse', 'HEAD'),
      referenceCommits: [],
    };
    const skills = [
      '.agents/skills/mms-perps-review-pr/SKILL.md',
      '.claude/skills/mms-perps-review-pr/SKILL.md',
      '.cursor/rules/mms-perps/RULE.md',
      '.skills-cache/metamask-skills/SKILL.md',
      '.skills.local',
    ];
    for (const name of skills) write(name, 'original\n');
    const run = {
      engineState: {
        evalExperiment: {
          experimentId: 'e',
          experimentKey: 'k',
          experimentManifestPath: '/experiment.json',
          packagePath: '/package.json',
          candidateStrategyFingerprint: 'f',
          trialId: 't',
          blind: {
            version: 1 as const,
            baseSha: spec.baseSha,
            problemDigest: 'p',
            referenceCommits: [],
            referencePatchId: 'r',
            forbiddenInputs: [],
            ...(review
              ? {
                  reviewInput: {
                    version: 1 as const,
                    source: { baseSha: '1', headSha: '2', treeSha: '3', diffSha256: '4' },
                  },
                }
              : {}),
          },
        },
      },
    };
    const trial = { ...spec, keepIgnored: DEFAULT_BLIND_KEEP_IGNORED, ...wholeParking(run) };
    const parking = { ...trial, ...reinstalledSkillParking(spec.capsule) };
    const present = () => skills.filter((name) => existsSync(path.join(repo, name)));
    assert.equal(command('isolate', trial).status, 'isolated');
    assert.deepEqual(present(), review ? [] : skills);
    if (!review) {
      // An isolation that left the originals in place must not lose them to a later parking.
      assert.deepEqual(command('park-reinstalled', parking).moved, []);
      assert.deepEqual(present(), skills);
    }
    if (review) {
      // The project's prepare hook installs them again; dispatch parks that copy.
      for (const name of skills) write(name, 'reinstalled\n');
      assert.equal(command('park-reinstalled', parking).status, 'parked-ignored');
      assert.deepEqual(present(), []);
      assert.deepEqual(command('park-reinstalled', parking).moved, [], 'nothing left to park');
    }
    assert.equal(readFileSync(path.join(repo, tracked), 'utf8'), 'team rule\n');
    assert.equal(git(repo, 'status', '--porcelain'), '');
    assert.equal(command('restore', trial).status, 'restored');
    const originals = () => {
      for (const name of skills)
        assert.equal(readFileSync(path.join(repo, name), 'utf8'), 'original\n', name);
    };
    originals();
    // A dispatch that lost its slot must not take the skills the restore just returned.
    assert.throws(() => command('park-reinstalled', parking), /no longer isolated/);
    originals();
  });
