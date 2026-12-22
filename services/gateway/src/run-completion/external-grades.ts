import path from 'node:path';

import { runEpisodeDir } from './run-episode.js';

/** The run's external grades, one JSON line each; absent until the first is recorded. */
export function externalGradesFile(runId: string): string {
  return path.join(runEpisodeDir(), 'grades', `${runId}.jsonl`);
}
