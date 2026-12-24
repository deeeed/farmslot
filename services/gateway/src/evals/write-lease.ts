import { realpathSync } from 'node:fs';
import path from 'node:path';

const writers = new Map<string, Promise<void>>();

/** One key per directory, whichever symlink names it (`/tmp` on macOS), also before it exists. */
function realDirectory(directory: string): string {
  try {
    return realpathSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return path.join(realDirectory(path.dirname(directory)), path.basename(directory));
  }
}

/** One writer at a time per directory, in the order they asked, each until it releases. */
export function directoryLease() {
  let release = () => {};
  return {
    async acquire(directory: string): Promise<void> {
      const dir = realDirectory(path.resolve(directory));
      const prior = writers.get(dir);
      const held = new Promise<void>((resolve) => (release = resolve));
      const tail = (prior ?? Promise.resolve()).then(() => held);
      writers.set(dir, tail);
      void tail.then(() => {
        if (writers.get(dir) === tail) writers.delete(dir);
      });
      await prior;
    },
    release: () => release(),
  };
}
