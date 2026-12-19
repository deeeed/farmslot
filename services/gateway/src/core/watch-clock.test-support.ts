import assert from 'node:assert/strict';
import { watch } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';

/** Drain Chokidar's startup throttles on a test clock before native producer writes. */
export async function withWatcherClock<T>(t: TestContext, start: () => Promise<T>): Promise<T> {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const value = await start();
    // Chokidar uses 0, 5, 50, 100 and 1000 ms throttles while discovering trees.
    t.mock.timers.tick(1001);
    return value;
  } finally {
    t.mock.timers.reset();
  }
}

/**
 * Cross what was written to `directory` before its watcher started. macOS merges a file's creation
 * and its removal into one event when they come close together; a watch that started between the
 * two then hears of neither. Once a marker written now is observed, earlier writes are behind it.
 * The witness stays open until the test ends: libuv restarts the shared stream when one closes.
 */
export async function drainNativeWatch(t: TestContext, directory: string): Promise<void> {
  const marker = path.join(directory, '.watch-drain');
  let observed = false;
  const witness = watch(directory, (_event, name) => {
    if (name === path.basename(marker)) observed = true;
  });
  t.after(() => witness.close());
  const deadline = performance.now() + 3000;
  while (!observed) {
    assert(performance.now() < deadline, `No native event from ${directory}`);
    await writeFile(marker, String(performance.now()));
    await sleep(10);
  }
  await rm(marker);
}

/** Advance production timers while native filesystem events run on the event loop. */
export function watcherClock(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return {
    flush: () => t.mock.timers.tick(1001),
    async until(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
      const deadline = performance.now() + 1500;
      while (!(await check()) && performance.now() < deadline) {
        t.mock.timers.tick(1);
        await setImmediate();
      }
      assert(await check(), label);
    },
  };
}
