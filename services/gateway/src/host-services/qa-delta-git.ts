import type { QaDeltaFile, QaDeltaRelation } from '@farmslot/protocol';

import { execArgvOnSlot } from '../core/exec.js';
import type { SlotVars } from '../core/index.js';

/* One command per staging. The slot is prepared later, so either head may still need a fetch by
 * exact SHA; that moves no ref and touches no worktree file. Exit 3 means Git cannot tell. */
const DELTA_SCRIPT = `
for commit in "$1" "$2"; do
  git cat-file -e "$commit^{commit}" 2>/dev/null ||
    git fetch --quiet --no-tags --no-write-fetch-head origin "$commit" || exit 3
done
git merge-base --is-ancestor "$1" "$2"
case $? in
  0) printf 'fast-forward\\0' ;;
  1) printf 'rewritten\\0'; exit 0 ;;
  *) exit 3 ;;
esac
git --no-optional-locks diff --raw --no-renames --ignore-submodules=none -z "$1" "$2" --
`;

/** How the new head moved since the prior QA head, from the slot's Git history. */
export async function readQaDelta(
  slot: SlotVars,
  priorHeadSha: string,
  headSha: string,
): Promise<{ deltaRelation: QaDeltaRelation; deltaFiles: QaDeltaFile[] }> {
  if (priorHeadSha === headSha) return { deltaRelation: 'identical', deltaFiles: [] };
  const result = await execArgvOnSlot(
    slot,
    ['sh', '-c', DELTA_SCRIPT, 'qa-delta', priorHeadSha, headSha],
    { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
  );
  const [relation, ...fields] = result.stdout.split('\0');
  if (result.exitCode !== 0 || (relation !== 'fast-forward' && relation !== 'rewritten'))
    return { deltaRelation: 'unknown', deltaFiles: [] };
  const deltaFiles: QaDeltaFile[] = [];
  // Raw records alternate ":<old mode> <new mode> …" and the path.
  for (let index = 0; index + 1 < fields.length; index += 2)
    deltaFiles.push({
      path: fields[index + 1]!,
      ...(/^:(160000 |\d+ 160000 )/.test(fields[index]!) ? { submodule: true } : {}),
    });
  return { deltaRelation: relation, deltaFiles };
}
