import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

export interface NodeSupportFile {
  relativePath: string;
  contentBase64: string;
  sha256: string;
  mode: number;
  size: number;
}

/**
 * One base64 string per distinct content, shared by every collected file that has it: the held
 * bundles of a farm's projects mostly carry the same files. Counted by the file entries still
 * reachable, so contents no bundle carries any more are released.
 */
const sharedContents = new Map<string, { base64: string; files: number }>();
const collectedFiles = new FinalizationRegistry<string>((sha256) => {
  const shared = sharedContents.get(sha256);
  if (shared && --shared.files === 0) sharedContents.delete(sha256);
});

function supportFile(relativePath: string, content: Buffer, mode: number): NodeSupportFile {
  const sha256 = createHash('sha256').update(content).digest('hex');
  let shared = sharedContents.get(sha256);
  if (!shared) {
    shared = { base64: content.toString('base64'), files: 0 };
    sharedContents.set(sha256, shared);
  }
  shared.files += 1;
  const file = { relativePath, contentBase64: shared.base64, sha256, mode, size: content.length };
  collectedFiles.register(file, sha256);
  return file;
}

/** Test seam: how many distinct contents are held. */
export function sharedSupportContentCount(): number {
  return sharedContents.size;
}

/**
 * Read a support tree as plain files. A symlink inside it is materialized as
 * its target's content (a linked directory is walked like a directory), so the
 * copy runs the same as the checkout as long as the link and its target share a
 * directory (recipe libraries link `x.mjs -> x.ts`). A link that dangles,
 * escapes the tree's real root, or loops back onto its own ancestor is refused.
 */
export async function collectSupportFiles(
  sourcePath: string,
  relativeDest: string,
  /** Receives every directory walked, so a caller can tell when the tree changed. */
  directories?: string[],
  /** Files the caller supplies itself, by destination path: never opened here. */
  supplied?: ReadonlyMap<string, NodeSupportFile>,
): Promise<NodeSupportFile[]> {
  if ((await lstat(sourcePath)).isSymbolicLink()) {
    throw new Error(`Node support refuses symlinked path ${sourcePath}`);
  }
  const rootRealPath = await realpath(sourcePath);
  return collectEntry(sourcePath, relativeDest, rootRealPath, [], directories, supplied);
}

async function collectEntry(
  sourcePath: string,
  relativeDest: string,
  rootRealPath: string,
  /** Real paths of the directories above sourcePath, outermost first. */
  ancestors: string[],
  directories?: string[],
  supplied?: ReadonlyMap<string, NodeSupportFile>,
): Promise<NodeSupportFile[]> {
  if (supplied?.has(relativeDest)) return [];
  let st = await lstat(sourcePath);
  let realPath = ancestors.length
    ? path.join(ancestors.at(-1)!, path.basename(sourcePath))
    : rootRealPath;
  if (st.isSymbolicLink()) {
    try {
      realPath = await realpath(sourcePath);
    } catch (error) {
      throw new Error(
        `Node support refuses symlink ${sourcePath}: its target does not resolve (${(error as NodeJS.ErrnoException).code ?? String(error)})`,
      );
    }
    const relative = path.relative(rootRealPath, realPath);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(
        `Node support refuses symlink ${sourcePath}: it resolves to ${realPath}, outside ${rootRealPath}`,
      );
    }
    st = await stat(realPath);
  }

  if (st.isDirectory()) {
    if (ancestors.includes(realPath)) {
      throw new Error(`Node support refuses symlink ${sourcePath}: it loops back to ${realPath}`);
    }
    directories?.push(sourcePath);
    const files: NodeSupportFile[] = [];
    for (const entry of await readdir(sourcePath, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      files.push(
        ...(await collectEntry(
          path.join(sourcePath, entry.name),
          path.join(relativeDest, entry.name),
          rootRealPath,
          [...ancestors, realPath],
          directories,
          supplied,
        )),
      );
    }
    return files;
  }

  if (!st.isFile()) return [];
  return [supportFile(relativeDest, await readFile(sourcePath), st.mode & 0o777)];
}

export { supportHash } from '../../../../scripts/lib/runner-observability-bundle.mjs';

/** Decoded size of the bundle's file contents. */
export function nodeSupportBundleBytes(
  files: readonly Pick<NodeSupportFile, 'contentBase64'>[],
): number {
  return files.reduce((total, file) => total + Buffer.byteLength(file.contentBase64, 'base64'), 0);
}
