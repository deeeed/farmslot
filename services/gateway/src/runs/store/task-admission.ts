import path from 'node:path';

import { taskDirectoryOf } from './paths.js';

const admittingTaskDirectories = new Map<string, number>();

/**
 * Hold a task directory while a run that names it is admitted, until it is registered
 * or refused. Run retention leaves held directories in place (ADR-039 Amendment 2).
 */
export async function withTaskAdmission<T>(
  taskFile: string | undefined,
  admit: () => Promise<T>,
): Promise<T> {
  if (!taskFile) return admit();
  const dir = taskDirectoryOf(taskFile);
  admittingTaskDirectories.set(dir, (admittingTaskDirectories.get(dir) ?? 0) + 1);
  try {
    return await admit();
  } finally {
    const holds = admittingTaskDirectories.get(dir)! - 1;
    if (holds) admittingTaskDirectories.set(dir, holds);
    else admittingTaskDirectories.delete(dir);
  }
}

export function hasTaskAdmissions(): boolean {
  return admittingTaskDirectories.size > 0;
}

export function isTaskDirectoryAdmitting(dir: string): boolean {
  return admittingTaskDirectories.has(path.resolve(dir));
}
