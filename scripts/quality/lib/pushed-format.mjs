import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { formatCheckCommand } from '../format.mjs';

const PRETTIER_CONFIG =
  /(^|\/)(\.prettierrc[^/]*|prettier\.config\.[^/]+|package\.(json|yaml)|\.prettierignore|\.editorconfig)$/;

/**
 * Checks `files` as commit `sha` holds them, with that commit's Prettier configuration, in a
 * temporary directory. Returns the exit status; files the commit deleted are not checked.
 */
export function checkPushedFormat(repoRoot, sha, files) {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'farmslot-pushed-format-')));
  try {
    const tree = path.join(directory, 'tree');
    // A private index: the checkout's own index and working tree stay untouched.
    const env = { ...process.env, GIT_INDEX_FILE: path.join(directory, 'index') };
    const git = (args, input) => {
      const result = spawnSync('git', args, {
        cwd: repoRoot,
        env,
        input,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      });
      if (result.status !== 0)
        throw new Error(`git ${args[0]} failed: ${result.stderr || result.error?.message}`);
      return result.stdout.split('\0').filter(Boolean);
    };
    git(['read-tree', sha]);
    const committed = git(['ls-files', '-z']);
    const changed = new Set(files);
    const wanted = committed.filter((file) => changed.has(file) || PRETTIER_CONFIG.test(file));
    git(['checkout-index', '-z', '--stdin', `--prefix=${tree}/`], wanted.join('\0'));
    const command = formatCheckCommand(files, tree);
    if (!command) return 0;
    const [node, script, ...args] = command;
    const result = spawnSync(node, [path.join(repoRoot, script), ...args], {
      cwd: tree,
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    return result.status ?? 1;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
