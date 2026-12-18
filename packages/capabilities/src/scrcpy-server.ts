// Pinned scrcpy-server (Apache-2.0, unmodified upstream release asset) vendored in
// assets/ for the Android passive stream source (ADR-081 §3.3). The node pushes this
// JAR to the device; its SHA-256 is checked against the pinned constant first.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const SCRCPY_SERVER_VERSION = '3.1';

/** SHA-256 published by upstream for the `scrcpy-server-v3.1` release asset. */
export const SCRCPY_SERVER_SHA256 =
  '958f0944a62f23b1f33a16e9eb14844c1a04b882ca175a738c16d23cb22b86c0';

/**
 * Absolute path of the vendored JAR. `assets/` sits beside both `src/` and `dist/`,
 * so the same relative URL resolves from source (tsx), the built dist, the published
 * package, and the node deployment (which syncs every `files` entry).
 */
export function scrcpyServerJarPath(): string {
  return fileURLToPath(
    new URL(`../assets/scrcpy-server-v${SCRCPY_SERVER_VERSION}.jar`, import.meta.url),
  );
}

/** Streams the file's SHA-256 and throws when it differs from the pinned constant. */
export async function verifyScrcpyServerJar(
  jarPath: string = scrcpyServerJarPath(),
): Promise<void> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(jarPath)) hash.update(chunk);
  const actual = hash.digest('hex');
  if (actual !== SCRCPY_SERVER_SHA256) {
    throw new Error(
      `scrcpy-server JAR at ${jarPath} has SHA-256 ${actual}; expected ${SCRCPY_SERVER_SHA256}`,
    );
  }
}
