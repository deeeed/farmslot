import type { SlotVars } from '../core/config.js';
import { execOnSlot, isDisconnectedRemote } from '../core/exec.js';
import { farmNodeCommand } from '../core/farm-node.js';
import { shellQuote } from '../core/tmux.js';

export function isReplaySlotDisconnected(vars: SlotVars): boolean {
  return isDisconnectedRemote(vars);
}

/**
 * Read the slot worktree's current branch name and HEAD commit SHA.
 * This helper dynamically imports `../core/exec.js` (unlike the static `execOnSlot`
 * helpers below) so tests that replace `core/exec.js` mid-suite still intercept
 * the idle-checkout guard.
 */
export async function readSlotCheckoutHead(
  vars: SlotVars,
): Promise<{ exitCode: number; branch: string | undefined; head: string | undefined }> {
  const git = `git -C ${shellQuote(vars.remoteRepo)}`;
  const { execOnSlot: readCheckout } = await import('../core/exec.js');
  const actual = await readCheckout(
    vars,
    `${git} rev-parse --abbrev-ref HEAD && ${git} rev-parse HEAD`,
  );
  const [branch, head] = actual.stdout.trim().split('\n');
  return { exitCode: actual.exitCode, branch, head };
}

export async function readSlotFileText(
  vars: SlotVars,
  filePath: string,
): Promise<{ exitCode: number; stdout: string }> {
  return execOnSlot(vars, `cat ${shellQuote(filePath)} 2>/dev/null`, vars.remoteRepo);
}

export async function removeSlotFiles(vars: SlotVars, filePaths: readonly string[]): Promise<void> {
  await execOnSlot(
    vars,
    `rm -f ${filePaths.map(shellQuote).join(' ')} 2>/dev/null`,
    vars.remoteRepo,
  );
}

/**
 * Clear the worker signals in `files` whose run finished, and leave every other
 * one exactly as it was.
 *
 * One remote script owns the whole decision, because every split between
 * deciding and acting is a window a worker can write into: `mark` publishes a
 * signal by renaming over the path (mark-io.cjs), so a name read as finished
 * can be live by the time anything acts on it.
 *
 * Per file: a signal that does not read as finished is skipped and never moved,
 * because the path is missing for an instant while a snapshot is held. One that
 * does is moved aside with one rename, judged again on only the bytes that
 * moved, and then either removed or put back. Putting back uses `link`, which
 * refuses an existing destination, so a worker that wrote while this was
 * deciding keeps its newer file and the snapshot is dropped.
 *
 * A clear that dies between the rename and the decision leaves the only copy
 * under the aside name, where the worker never looks. Every candidate name is
 * swept for such leftovers first - including names whose original is absent,
 * which is exactly the state that interruption leaves behind.
 *
 * Returns the files it removed, and every name it touched - moved aside or
 * swept - whose path is still missing when it returns. A failure that ends with
 * the signal back in place is not a loss and is not reported as one, and a name
 * that never had a signal is not touched and so is never reported.
 */
export async function clearStartRefusedSignals(
  vars: SlotVars,
  workerTaskDir: string,
  files: readonly string[],
  refusedStatus: string,
): Promise<{ removed: string[]; lost: string[] }> {
  const script = `
const fs = require('node:fs');
const path = require('node:path');
const [refusedStatus, ...files] = process.argv.slice(1);
const removed = [];
const moved = [];
const swept = [];

const statusOf = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).status;
  } catch {
    return null;
  }
};

// Put a snapshot back without overwriting anything: link refuses an existing
// destination, where rename would replace a signal written since.
const restore = (aside, file) => {
  try {
    fs.linkSync(aside, file);
  } catch (error) {
    if (error.code !== 'EEXIST') return;
  }
  try {
    fs.rmSync(aside);
  } catch {}
};

// Recover what an interrupted clear left behind, before anything else and for
// every name, including one whose signal is otherwise missing - which is the
// state interruption leaves.
for (const file of files) {
  const prefix = path.basename(file) + '.replay-clear.';
  let entries = [];
  try {
    entries = fs.readdirSync(path.dirname(file)).filter((entry) => entry.startsWith(prefix));
  } catch {}
  if (entries.length === 0) continue;
  // A recovery that cannot put the only copy back leaves the path missing, and
  // the loop below then skips that name because it reads as nothing. Record the
  // name here so the final state covers it.
  swept.push(file);
  for (const entry of entries) restore(path.join(path.dirname(file), entry), file);
}

for (const file of files) {
  // A live signal is never moved. Taking one aside leaves the path missing for
  // an instant, and a worker's own mark reads an absent signal as {} and
  // republishes it without its attempt id, metadata or timing - history this
  // clear has no business touching. Only a signal that reads as finished is a
  // candidate, and the bytes that move are judged again below in case it
  // changed in between.
  if (statusOf(file) !== refusedStatus) continue;
  const aside = file + '.replay-clear.' + process.pid;
  try {
    fs.renameSync(file, aside);
  } catch {
    continue;
  }
  moved.push(file);
  if (statusOf(aside) === refusedStatus) {
    try {
      fs.rmSync(aside);
      removed.push(file);
    } catch {}
    continue;
  }
  restore(aside, file);
}

// Final state, and only for names this clear actually touched - moved aside or
// swept for leftovers. A role signal that never existed is neither, so it is
// not a loss. A name another clear removed in the meantime can still land here:
// from inside this process that is indistinguishable from a snapshot that never
// came back, and reporting it is the safe way round.
const lost = [...new Set([...moved, ...swept])].filter(
  (file) => !removed.includes(file) && !fs.existsSync(file),
);
process.stdout.write(JSON.stringify({ removed, lost }));
`;

  const result = await execOnSlot(
    vars,
    farmNodeCommand(
      `-e ${shellQuote(script)} ${shellQuote(refusedStatus)} ${files
        .map((file) => shellQuote(`${workerTaskDir}/${file}`))
        .join(' ')}`,
      vars,
    ),
    vars.remoteRepo,
  );
  const relative = (file: unknown): string => String(file).slice(`${workerTaskDir}/`.length);
  if (result.exitCode !== 0) {
    console.warn(
      `[run] worker signal cleanup failed in ${workerTaskDir} (exit ${result.exitCode}: ${result.stderr.trim() || result.stdout.trim() || 'no output'})`,
    );
    return { removed: [], lost: [] };
  }
  try {
    const parsed = JSON.parse(result.stdout.trim() || '{}') as {
      removed?: unknown;
      lost?: unknown;
    };
    return {
      removed: Array.isArray(parsed.removed) ? parsed.removed.map(relative) : [],
      lost: Array.isArray(parsed.lost) ? parsed.lost.map(relative) : [],
    };
  } catch {
    console.warn(`[run] worker signal cleanup returned no readable result in ${workerTaskDir}`);
    return { removed: [], lost: [] };
  }
}
