// The files of a finished task directory, named as the archive will name them.
import { closeSync, openSync, readdirSync, readSync } from 'node:fs';
import path from 'node:path';

import {
  RESULT_PACKAGE_FILENAMES,
  shouldSkipBundleFile,
  shouldSkipBundleFilesystemEntry,
} from '../copy-tree.js';

import { type PackTaskScrubber, refusePack } from './types.js';

export interface TaskTreeFile {
  source: string;
  /** Task-relative path on disk, as the task's own files name it. */
  original: string;
  /** Task-relative path in the archive, scrubbed. */
  relative: string;
}

/** A shell launcher beside TASK.md (`mark`, a harness shim). It only works on this machine. */
function isRootLauncher(source: string, relative: string): boolean {
  if (relative.includes('/')) return false;
  if (relative === 'mark') return true;
  const head = Buffer.alloc(2);
  const fd = openSync(source, 'r');
  try {
    return readSync(fd, head, 0, 2, 0) === 2 && head.toString('latin1') === '#!';
  } finally {
    closeSync(fd);
  }
}

function scrubbedNames(
  names: readonly string[],
  parent: string,
  scrubber: PackTaskScrubber,
): Map<string, string> {
  const byScrubbed = new Map<string, string>();
  for (const name of names) {
    const { text, refused } = scrubber.name(name);
    if (refused) refusePack(`a file name in ${parent || 'the task directory'} matches ${refused}.`);
    // A line break would split one member of the archive listing into two.
    if (/\p{Cc}/u.test(text))
      refusePack(`a file name in ${parent || 'the task directory'} holds a control character.`);
    if (byScrubbed.has(text))
      refusePack(`two names in ${parent || 'the task directory'} both become ${text}.`);
    byScrubbed.set(text, name);
  }
  return byScrubbed;
}

/** Walks the task directory in name order. Skipped entries go to `missingData`. */
export function readTaskTree(
  taskDir: string,
  scrubber: PackTaskScrubber,
  missingData: string[],
): TaskTreeFile[] {
  const files: TaskTreeFile[] = [];
  const walk = (directory: string, originalParent: string, parent: string): void => {
    const entries = new Map(
      readdirSync(directory, { withFileTypes: true }).map((entry) => [entry.name, entry]),
    );
    const names = scrubbedNames([...entries.keys()].sort(), parent, scrubber);
    for (const [scrubbed, name] of names) {
      const entry = entries.get(name)!;
      const source = path.join(directory, name);
      const relative = parent ? `${parent}/${scrubbed}` : scrubbed;
      const original = originalParent ? `${originalParent}/${name}` : name;
      if (entry.isSymbolicLink()) refusePack(`${relative} is a symbolic link.`);
      if (entry.isDirectory()) {
        if (
          shouldSkipBundleFilesystemEntry(name, true) ||
          shouldSkipBundleFilesystemEntry(name, false)
        )
          missingData.push(`skipped:${relative}/`);
        else walk(source, original, relative);
        continue;
      }
      if (!entry.isFile()) refusePack(`${relative} is not a regular file.`);
      if (isRootLauncher(source, relative)) continue;
      if (shouldSkipBundleFile(name)) missingData.push(`skipped:${relative}`);
      else if (RESULT_PACKAGE_FILENAMES.includes(name)) missingData.push(`not-packed:${relative}`);
      else files.push({ source, original, relative });
    }
  };
  walk(taskDir, '', '');
  return files;
}

/** Replaces the task, repo, and review directories in every spelling this machine uses. */
export function pathReplacer(
  taskDirs: readonly string[],
  repoRoots: readonly string[],
  reviewDirs: readonly string[] = [],
): (text: string) => string {
  const names = new Map<string, string>();
  const add = (paths: readonly string[], marker: string) => {
    for (const file of paths) {
      names.set(file, marker);
      // macOS reaches /private/tmp and /private/var without the prefix too.
      if (file.startsWith('/private/')) names.set(file.slice('/private'.length), marker);
    }
  };
  add(repoRoots, '<repo>');
  add(taskDirs, '<task>');
  add(reviewDirs, '<review>');
  const longestFirst = [...names].sort(([a], [b]) => b.length - a.length);
  const patterns = longestFirst.map(([file, marker]) => ({
    marker,
    // Not a prefix of a longer name: /dev/app is not inside /dev/app-2.
    pattern: new RegExp(`${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'g'),
  }));
  return (text: string) =>
    patterns.reduce((out, { pattern, marker }) => out.replace(pattern, marker), text);
}

/**
 * A scrubbed text and a scrubbed file name hold different markers, so a path in a text would no
 * longer name its file. Gives each renamed file or directory as the texts spell it, and its name.
 */
export function renamedNames(
  files: readonly TaskTreeFile[],
  scrubber: PackTaskScrubber,
): { from: string; to: string }[] {
  const names = new Map<string, string>();
  for (const { original, relative } of files) {
    const packed = relative.split('/');
    for (const [index, name] of original.split('/').entries()) {
      const to = packed[index]!;
      const from = name === to ? to : scrubber.text(name, 'text').text;
      if (from && from !== to) names.set(from, to);
    }
  }
  return [...names]
    .map(([from, to]) => ({ from, to }))
    .sort((a, b) => b.from.length - a.from.length);
}
