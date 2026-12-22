import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { isRecord } from '@farmslot/protocol';

import { runEpisodeDir } from './run-episode.js';

/** The run's external grades, one JSON line each; absent until the first is recorded. */
export function externalGradesFile(runId: string): string {
  return path.join(runEpisodeDir(), 'grades', `${runId}.jsonl`);
}

/** Whether one grade was stored in full; an append cut short leaves no grade. */
export async function hasExternalGrade(runId: string): Promise<boolean> {
  let lines: string[];
  try {
    lines = (await readFile(externalGradesFile(runId), 'utf8')).split('\n');
  } catch (error) {
    // No grade has been recorded for the run.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  return lines.some((line) => {
    try {
      const grade: unknown = JSON.parse(line);
      return isRecord(grade) && typeof grade.verdict === 'string';
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return false;
    }
  });
}
