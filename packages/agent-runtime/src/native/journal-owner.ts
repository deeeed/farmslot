import { open } from 'node:fs/promises';

/** A session journal's owner, from its first line (the session's info record). */
export async function readJournalOwner(file: string): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(file, 'r');
  } catch (error) {
    // Removed since the directory was read: nothing to count.
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const lines = handle.readLines({ start: 0 });
    for await (const line of lines) {
      lines.close();
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch (error) {
        // A torn first line has no session in it yet, as the host's own reader treats it.
        if (error instanceof SyntaxError) return undefined;
        throw error;
      }
      if (!record || typeof record !== 'object' || !('info' in record)) return undefined;
      const info: unknown = record.info;
      return info && typeof info === 'object' && 'ownerPrincipalId' in info
        ? typeof info.ownerPrincipalId === 'string'
          ? info.ownerPrincipalId
          : undefined
        : undefined;
    }
    return undefined;
  } finally {
    await handle.close();
  }
}
