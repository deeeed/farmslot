import { closeSync, openSync, readSync } from 'node:fs';
import { open } from 'node:fs/promises';

const HEADER_CHUNK_BYTES = 16 * 1024;

function ownerOf(line: string): string | undefined {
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
      return ownerOf(line);
    }
    return undefined;
  } finally {
    await handle.close();
  }
}

/** `readJournalOwner` for the host's own synchronous readers, of a journal that exists. */
export function readJournalOwnerSync(file: string): string | undefined {
  const fd = openSync(file, 'r');
  try {
    const parts: Buffer[] = [];
    for (let position = 0; ; ) {
      const chunk = Buffer.allocUnsafe(HEADER_CHUNK_BYTES);
      const read = readSync(fd, chunk, 0, chunk.length, position);
      if (read <= 0) return undefined;
      const newline = chunk.subarray(0, read).indexOf(10);
      parts.push(chunk.subarray(0, newline === -1 ? read : newline));
      if (newline !== -1) return ownerOf(Buffer.concat(parts).toString('utf8'));
      position += read;
    }
  } finally {
    closeSync(fd);
  }
}
