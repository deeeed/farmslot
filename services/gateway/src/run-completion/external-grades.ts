import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { isRecord, type RunExternalGrade } from '@farmslot/protocol';

import { runEpisodeDir } from './run-episode.js';

/** The run's external grades, one JSON line each; absent until the first is recorded. */
export function externalGradesFile(runId: string): string {
  return path.join(runEpisodeDir(), 'grades', `${runId}.jsonl`);
}

async function readJournal(runId: string): Promise<string> {
  try {
    return await readFile(externalGradesFile(runId), 'utf8');
  } catch (error) {
    // No grade has been recorded for the run.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

export async function appendExternalGrade(runId: string, grade: RunExternalGrade): Promise<void> {
  const file = externalGradesFile(runId);
  await mkdir(path.dirname(file), { recursive: true });
  // An append cut short left no newline; this grade must not join that line.
  const journal = await readJournal(runId);
  const separator = journal && !journal.endsWith('\n') ? '\n' : '';
  // One write call per line: concurrent appends never interleave inside a line.
  await appendFile(file, `${separator}${JSON.stringify(grade)}\n`, 'utf8');
}

/** Whether one grade was stored in full; an append cut short leaves no grade. */
export async function hasExternalGrade(runId: string): Promise<boolean> {
  return (await readJournal(runId)).split('\n').some((line) => {
    try {
      const grade: unknown = JSON.parse(line);
      if (!isRecord(grade) || !Array.isArray(grade.scale)) return false;
      const named = [grade.source, grade.grader, grade.verdict, grade.gradedAt, grade.recordedAt];
      return (
        named.every((value) => typeof value === 'string' && value !== '') &&
        grade.scale.includes(grade.verdict)
      );
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return false;
    }
  });
}
