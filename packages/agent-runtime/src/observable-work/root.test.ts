import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { resolveWorkRoot } from './root.js';
import { temporaryDirectory } from './work.test-support.js';

describe('observable work root', () => {
  it('prefers the argument, then the environment, and never falls back from a bad one', () => {
    const env = { OBSERVABLE_WORK_ROOT: '/from/environment' };
    assert.deepEqual(resolveWorkRoot({ root: '/from/argument', env }), {
      path: '/from/argument',
      source: 'argument',
    });
    assert.equal(resolveWorkRoot({ env }).path, '/from/environment');
    assert.throws(() => resolveWorkRoot({ root: 'relative', env }), { exitCode: 2 });
    assert.throws(() => resolveWorkRoot({ env: { OBSERVABLE_WORK_ROOT: 'relative' } }), {
      exitCode: 2,
    });
    assert.throws(() => resolveWorkRoot({ env: { OBSERVABLE_WORK_ROOT: '' } }), { exitCode: 2 });
  });

  it('gives two linked worktrees distinct roots, whatever Git variables are inherited', (t) => {
    const directory = temporaryDirectory(t);
    const main = path.join(directory, 'main');
    const linked = path.join(directory, 'linked');
    mkdirSync(main);
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
        cwd: main,
        encoding: 'utf8',
      });
    git('init', '-q');
    git('-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'first');
    git('worktree', 'add', '-q', linked);
    const env = { PATH: process.env.PATH, HOME: directory, XDG_STATE_HOME: 'relative' };
    const first = resolveWorkRoot({ cwd: main, env });
    const second = resolveWorkRoot({ cwd: linked, env });
    assert.notEqual(first.path, second.path);
    const key = createHash('sha256').update(`${main}\0${main}/.git`).digest('hex');
    assert.equal(first.path, path.join(directory, '.local/state/observable-work/v1', key));
    const inherited = { ...env, GIT_DIR: path.join(main, '.git'), GIT_WORK_TREE: main };
    assert.deepEqual(resolveWorkRoot({ cwd: linked, env: inherited }), second);
    // One checkout reached by another name, or from a folder inside it, is still one root.
    symlinkSync(main, path.join(directory, 'alias'));
    mkdirSync(path.join(main, 'nested'));
    assert.deepEqual(resolveWorkRoot({ cwd: path.join(directory, 'alias', 'nested'), env }), first);
    const state = path.join(directory, 'xdg');
    assert.ok(
      resolveWorkRoot({ cwd: main, env: { ...env, XDG_STATE_HOME: state } }).path.startsWith(state),
    );
    assert.deepEqual(readdirSync(main).sort(), ['.git', 'nested']);
    assert.throws(() => resolveWorkRoot({ cwd: directory, env }), {
      exitCode: 2,
      message: /Pass an absolute --root/,
    });
  });
});
