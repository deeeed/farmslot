// One secret in one file that only this user can read, whole or not at all.
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

/** No refusal repeats any part of the file's content. */
export function readPrivateFile(file: string, refuse: (message: string) => never): string {
  const stats = statSync(file);
  if (!stats.isFile()) refuse(`${file} is not a file.`);
  if (process.platform !== 'win32' && stats.mode & 0o077)
    refuse(`${file} can be read by other users. Run: chmod 600 ${file}`);
  return readFileSync(file, 'utf8').trim();
}

export function writePrivateFile(file: string, value: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const partial = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(partial, `${value}\n`, { mode: 0o600, flag: 'wx' });
    chmodSync(partial, 0o600);
    renameSync(partial, file);
  } finally {
    rmSync(partial, { force: true });
  }
}
