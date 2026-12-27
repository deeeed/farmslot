// `recipeLibraries: []` in a real blind capsule: its worker cannot run the recipe harness the
// machine pins and installs, and any other trial's worker still can.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { withBlindTrialBoundary } from './blind-git.js';
import { blindGit, darwin, home, trial, write } from './blind-native-worker.test-support.js';

const COMMANDS = ['mm-harness', 'recipe-runner'];
const global = path.join(home, 'npm-global/bin');
for (const name of COMMANDS) write(path.join(global, name), '#!/bin/sh\necho global\n', 0o755);
const pinned = write(path.join(home, 'pin/bin/mm-harness'), '#!/bin/sh\necho pinned\n', 0o755);
process.env.PATH = `${global}:${process.env.PATH}`;
const recipeEnvironment = { MM_HARNESS_BIN: pinned, RECIPE_LIBRARY_PATH: `core=${home}/core` };

for (const noRecipes of [true, undefined] as const)
  test(
    `a ${noRecipes ? 'no-recipe' : 'recipe'} trial worker ${noRecipes ? 'cannot' : 'can'} run the harness`,
    darwin,
    async (t) => {
      const f = trial(t, { noRecipes });
      const { session, close } = await f.start(f.launch({ set: recipeEnvironment }));
      const native = (command: string) => f.turn(session.id, command);
      const terminal = async (command: string) => {
        const boundary = { capsule: f.spec.capsule, baseSha: f.spec.baseSha, noRecipes };
        const result = spawnSync('/bin/sh', ['-c', withBlindTrialBoundary(command, boundary)], {
          cwd: f.repo,
          encoding: 'utf8',
          env: { ...process.env, ...recipeEnvironment },
        });
        return { exit: result.status, out: result.stdout, err: result.stderr };
      };
      for (const run of [native, terminal]) {
        for (const name of COMMANDS) {
          const result = await run(`${name} --version`);
          if (noRecipes) {
            assert.equal(result.exit, 1, name);
            assert.match(
              result.err,
              new RegExp(`${name} is disabled for this no-recipe baseline trial`),
            );
          } else {
            assert.equal(result.exit, 0, result.err);
            assert.equal(result.out, name === 'mm-harness' ? 'pinned\n' : 'global\n');
          }
        }
        const seen = await run('echo "${MM_HARNESS_BIN-unset} ${RECIPE_LIBRARY_PATH-unset}"');
        const expected = noRecipes ? 'unset unset' : Object.values(recipeEnvironment).join(' ');
        assert.equal(seen.out, `${expected}\n`);
      }
      // The host's own harness is untouched, and a capsule that lost its stand-ins does not launch.
      assert.equal(spawnSync(pinned, { encoding: 'utf8' }).stdout, 'pinned\n');
      const standIn = path.join(f.spec.capsule, 'boundary/bin/mm-harness');
      assert.equal(existsSync(standIn), noRecipes === true);
      if (noRecipes) {
        // The shell skips a file it cannot execute and finds the installed harness instead.
        chmodSync(standIn, 0o600);
        assert.throws(() => blindGit('verify', f.spec), /worker boundary is missing/);
        rmSync(standIn);
        assert.throws(() => blindGit('verify', f.spec), /worker boundary is missing/);
      }
      assert.equal((await close()).processStopped, true);
      blindGit('restore', f.spec);
    },
  );
