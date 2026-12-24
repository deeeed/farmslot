import path from 'node:path';

const writers = new Map<string, Promise<void>>();

/** One writer at a time per directory, in the order they asked, each until it releases. */
export function directoryLease() {
  let release = () => {};
  return {
    async acquire(directory: string): Promise<void> {
      const dir = path.resolve(directory);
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
