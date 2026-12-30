import fs from 'node:fs';
import path from 'node:path';

const MAX_COPIES = 16;

/**
 * Copy the entries `include` accepts: file modes and link targets stay as they are, and every
 * directory is left owner-writable, since a source can hold read-only ones (staged skills bundles
 * are 0500) whose entries could not be moved or removed. Files are copied concurrently, cloned
 * where the volume can. Returns the copied links.
 */
export async function copyInputTree(
  source: string,
  destination: string,
  include: (file: string) => boolean,
): Promise<Array<{ original: string; retained: string }>> {
  const links: Array<{ original: string; retained: string }> = [];
  const files: Array<{ original: string; retained: string }> = [];
  const visit = (original: string, retained: string): void => {
    if (!include(original)) return;
    const stat = fs.lstatSync(original);
    if (stat.isDirectory()) {
      fs.mkdirSync(retained, { recursive: true });
      fs.chmodSync(retained, (stat.mode & 0o7777) | 0o700);
      for (const name of fs.readdirSync(original))
        visit(path.join(original, name), path.join(retained, name));
    } else if (stat.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(original), retained);
      links.push({ original, retained });
    } else if (stat.isFile()) files.push({ original, retained });
    else throw new Error(`Unsupported task input: ${original}`);
  };
  visit(source, destination);
  let next = 0;
  let failed = false;
  const copyNext = async (): Promise<void> => {
    while (!failed && next < files.length) {
      const { original, retained } = files[next++]!;
      try {
        await fs.promises.copyFile(original, retained, fs.constants.COPYFILE_FICLONE);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  // All settle first, so no copy is still writing when the caller removes a failed tree.
  const settled = await Promise.allSettled(Array.from({ length: MAX_COPIES }, copyNext));
  for (const result of settled) if (result.status === 'rejected') throw result.reason;
  return links;
}
