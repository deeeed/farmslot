// The context image cap swaps older images for IMAGE_OMITTED, so a model that re-reads a dropped
// screenshot pushes another one out and can loop on the same files indefinitely. This guard
// blocks a Pi `read` of an unchanged image once it has been read FARMSLOT_PI_MAX_IMAGE_REREADS
// times; a change on disk (mtime or size) starts the count over. Counts follow the file, so a
// symlink or a case variant on a case-insensitive filesystem shares one allowance.
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** Default number of reads allowed for one unchanged image file. */
export const DEFAULT_MAX_IMAGE_REREADS = 3;

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);

/** `FARMSLOT_PI_MAX_IMAGE_REREADS` as a positive integer, or the default when unset or invalid. */
export function resolveMaxImageRereads(env = process.env) {
  const raw = env?.FARMSLOT_PI_MAX_IMAGE_REREADS?.trim();
  const parsed = Number(raw);
  return raw && /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(parsed)
    ? parsed
    : DEFAULT_MAX_IMAGE_REREADS;
}

// Mirrors Pi's read path handling: a leading `@` is dropped, `~` is the home directory, and
// relative paths resolve against the session cwd.
function resolveReadPath(filePath, cwd) {
  const bare = filePath.startsWith('@') ? filePath.slice(1) : filePath;
  const expanded =
    bare === '~' ? homedir() : bare.startsWith('~/') ? path.join(homedir(), bare.slice(2)) : bare;
  return path.resolve(cwd, expanded);
}

function statFile(file) {
  try {
    const st = statSync(file);
    return st.isFile() ? st : undefined;
  } catch {
    // A missing or unreadable path is the read tool's error to report, not a reason to block.
    return undefined;
  }
}

/** Per-session read counter for image files; `check` returns Pi's `{ block, reason }` result. */
export function createImageRereadGuard(maxRereads = resolveMaxImageRereads()) {
  const reads = new Map();
  return {
    check(event, cwd = process.cwd()) {
      if (event?.toolName !== 'read' || typeof event.input?.path !== 'string') return undefined;
      const file = resolveReadPath(event.input.path, cwd);
      if (!IMAGE_EXTENSIONS.has(path.extname(file).toLowerCase())) return undefined;
      const st = statFile(file);
      if (!st) return undefined;
      const key = st.ino > 0 ? `${st.dev}:${st.ino}` : file;
      const fingerprint = `${st.mtimeMs}:${st.size}`;
      const prior = reads.get(key);
      const count = prior?.fingerprint === fingerprint ? prior.count + 1 : 1;
      if (count > maxRereads) {
        return {
          block: true,
          reason:
            `${event.input.path} was already read ${prior.count} times and has not changed. ` +
            'Older images are omitted from context by the image cap, so reading it again only ' +
            'pushes out another one. Use your earlier notes on it or inspect a different artifact.',
        };
      }
      reads.set(key, { fingerprint, count });
      return undefined;
    },
    clear() {
      reads.clear();
    },
  };
}
