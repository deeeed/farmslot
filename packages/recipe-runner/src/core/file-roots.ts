import { realpath } from 'node:fs/promises';
import path from 'node:path';

import { isRecord } from './json.js';
import { isPathWithin, statFileWithinRoot } from './path.js';
import type { ActionExecutionContext } from './types.js';

export type RecipeFileAction = 'assert_file' | 'assert_json' | 'index_artifacts';

/**
 * Resolve a readable file inside the recipe's allowed roots. Relative paths check
 * RECIPE_ARTIFACTS_DIR first (where recipe commands and actions write run-local
 * evidence) and fall back to projectRoot only on ENOENT. Absolute paths must
 * resolve strictly within either root.
 */
export async function locateReadableFile(
  filePath: string,
  context: ActionExecutionContext,
  action: 'assert_file' | 'assert_json',
): Promise<{ root: string; path: string }> {
  if (path.isAbsolute(filePath)) {
    const located = await locateAbsolutePathInRoots(filePath, context, action);
    return {
      root: located.root === 'artifacts' ? context.artifactsDir : context.projectRoot,
      path: located.path,
    };
  }
  if (await fileExistsWithinRoot(context.artifactsDir, filePath)) {
    return { root: context.artifactsDir, path: filePath };
  }
  return { root: context.projectRoot, path: filePath };
}

export async function locateAbsolutePathInRoots(
  candidate: string,
  context: ActionExecutionContext,
  action: RecipeFileAction,
): Promise<{ root: 'artifacts' | 'project'; path: string }> {
  const real = await realpath(candidate);
  // The attempt directory may sit inside the project; the more specific root wins.
  for (const [root, directory] of [
    ['artifacts', context.artifactsDir],
    ['project', context.projectRoot],
  ] as const) {
    let rootReal: string;
    try {
      rootReal = await realpath(directory);
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') continue;
      throw error;
    }
    if (isPathWithin(rootReal, real) && real !== rootReal)
      return { root, path: path.relative(rootReal, real) };
  }
  throw new Error(
    `${action} path ${candidate} is outside the project root and RECIPE_ARTIFACTS_DIR.`,
  );
}

export async function fileExistsWithinRoot(root: string, relativePath: string): Promise<boolean> {
  try {
    await statFileWithinRoot(root, relativePath);
    return true;
  } catch (error) {
    // Only absence selects the other root; escapes and unreadable files still fail the node.
    if (isRecord(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}
