import path from 'node:path';

import { literalReplacement } from '@farmslot/protocol/scripts/literal-replacement.mjs';

import type { PathMapping } from './paths-migrate-plan.js';

/**
 * A review workspace snapshot's launch command embeds its TASK.md and mark paths, shell-quoted,
 * in prose. Rewrites both to their migrated location and records each change. The recipe harness
 * that owns the quoting is large, so it loads only for a snapshot that needs it.
 */
export async function migrateReviewPrompt(
  prompt: string,
  taskPath: string,
  translate: (value: string) => string,
  changes: PathMapping[],
): Promise<string> {
  const { shellQuote } = await import('@farmslot/recipe-cli/harness');
  let migrated = prompt;
  for (const name of ['TASK.md', 'mark']) {
    const prior = path.posix.join(taskPath, name);
    const next = translate(prior);
    if (next !== prior && migrated.includes(shellQuote(prior))) {
      migrated = migrated.replaceAll(shellQuote(prior), literalReplacement(shellQuote(next)));
      changes.push({ source: prior, target: next });
    }
  }
  return migrated;
}
