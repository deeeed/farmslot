// The checkout facts the task view shows and compares proof against.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface TaskViewCheckout {
  target: string;
  branch?: string;
  head?: string;
}

export function readCheckout(target: string): CheckoutRead {
  // `status --watch` redraws every two seconds. Ask git again only when HEAD or the
  // ref it names changes, so an idle watch spawns no processes.
  const key = checkoutKey(target);
  const cached = key ? checkoutCache.get(target) : undefined;
  if (cached && cached.key === key) return cached.read;
  const branch = gitLine(target, ['rev-parse', '--abbrev-ref', 'HEAD']);
  // Both forms from one process: the display's abbreviation is too short to compare commits by.
  const [commit, head] = gitLine(target, HEAD_FORMS)?.split(' ') ?? [];
  const view = { target, ...(branch ? { branch } : {}), ...(head ? { head } : {}) };
  const read = { view, ...(commit ? { commit } : {}) };
  if (key && branch && head) checkoutCache.set(target, { key, read });
  return read;
}

interface CheckoutRead {
  view: TaskViewCheckout;
  /** HEAD in full. */
  commit?: string;
}

const HEAD_FORMS = ['log', '-1', '--no-show-signature', '--format=%H %h'];
const checkoutCache = new Map<string, { key: string; read: CheckoutRead }>();

/** HEAD's content plus the modification time of the ref it names; undefined when unreadable. */
function checkoutKey(target: string): string | undefined {
  try {
    let gitDir = path.join(target, '.git');
    if (fs.statSync(gitDir).isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitDir, 'utf8'));
      if (!pointer) return undefined;
      gitDir = path.resolve(target, pointer[1].trim());
    }
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    const ref = /^ref:\s*(.+)$/.exec(head)?.[1];
    if (!ref) return head;
    const commonDir = fs.existsSync(path.join(gitDir, 'commondir'))
      ? path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim())
      : gitDir;
    // Reftable keeps a placeholder HEAD and no ref files to watch: do not reuse.
    if (fs.existsSync(path.join(commonDir, 'reftable'))) return undefined;
    const packed = path.join(commonDir, 'packed-refs');
    const refFile =
      [path.join(gitDir, ref), path.join(commonDir, ref)].find((file) => fs.existsSync(file)) ??
      (fs.existsSync(packed) && fs.readFileSync(packed, 'utf8').includes(` ${ref}\n`)
        ? packed
        : undefined);
    if (!refFile) return undefined;
    return `${head}|${refFile}|${fs.statSync(refFile).mtimeMs}`;
  } catch {
    return undefined;
  }
}

// A checkout that is not a repository yet answers neither read.
function gitLine(target: string, args: readonly string[]): string | undefined {
  const result = spawnSync('git', ['-C', target, ...args], { encoding: 'utf8' });
  if (result.status !== 0) return undefined;
  return result.stdout.trim() || undefined;
}
