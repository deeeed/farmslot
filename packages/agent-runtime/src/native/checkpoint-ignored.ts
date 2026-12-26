// Which files a restore must leave because the state it goes back to ignores them.
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';

import { git } from './workspace.js';

interface RestoreTrees {
  root: string;
  gitDir: string;
  /** Holds this step's temporary files. */
  indexDir: string;
  /** The files as they are. */
  safety: string;
  /** The checkpoint to go back to. */
  from: string;
}

/** The paths that the ignore rules in `rules`, a folder with only the `.gitignore` files, cover. */
async function ignored(gitDir: string, rules: string, paths: readonly string[]): Promise<string[]> {
  try {
    // `check-ignore` refuses literal pathspecs; the leading `./` keeps a path that starts with `:`
    // from being read as anything else.
    const listed = await git(
      rules,
      [
        '--no-literal-pathspecs',
        `--git-dir=${gitDir}`,
        `--work-tree=${rules}`,
        'check-ignore',
        '--no-index',
        '-z',
        '--stdin',
      ],
      64 * 1024 * 1024,
      {},
      paths.map((file) => `./${file}\0`).join(''),
    );
    return listed
      .split('\0')
      .filter(Boolean)
      .map((file) => file.slice(2));
  } catch (error) {
    // How Git says that none is ignored.
    if ((error as { code?: unknown }).code === 1) return [];
    throw error;
  }
}

/**
 * The tree to restore: `from`, plus those files of `deleted` that its own ignore rules cover. A
 * checkpoint never lists an ignored file, so its absence there does not mean that the file did not
 * exist, and a restore must not delete it.
 */
export async function withIgnoredFiles(
  { root, gitDir, indexDir, safety, from }: RestoreTrees,
  deleted: readonly string[],
): Promise<string> {
  if (!deleted.length) return from;
  const work = path.join(indexDir, 'restore');
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { mode: 0o700 });
  try {
    const env = { GIT_INDEX_FILE: path.join(indexDir, 'restore', 'index') };
    const rules = path.join(work, 'rules');
    await mkdir(rules);
    await git(root, ['read-tree', from], undefined, env);
    const files = await git(
      root,
      ['ls-files', '-z', '--cached', '--ignored', '--exclude=.gitignore'],
      undefined,
      env,
    );
    await git(
      root,
      ['checkout-index', '-z', '--stdin', `--prefix=${rules}/`],
      undefined,
      env,
      files,
    );
    const kept = new Set(await ignored(gitDir, rules, deleted));
    if (!kept.size) return from;
    const entries = (await git(root, ['ls-tree', '-r', '-z', safety], 256 * 1024 * 1024))
      .split('\0')
      .filter((entry) => kept.has(entry.slice(entry.indexOf('\t') + 1)));
    await git(
      root,
      ['update-index', '-z', '--index-info'],
      undefined,
      env,
      `${entries.join('\0')}\0`,
    );
    return (await git(root, ['write-tree'], undefined, env)).trim();
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
