// Reads of the gateway's stores: a file that is not there is undefined, a broken one throws.
import { readdir, readFile } from 'node:fs/promises';

export type Json = Record<string, unknown>;

/** A gateway store file that exists but cannot be read or parsed. */
export class StoreReadError extends Error {
  constructor(file: string, cause: unknown) {
    super(`${file}: ${(cause as Error).message}`, { cause });
  }
}

export const missing = (error: unknown) =>
  ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

/** A JSON file, or undefined when it does not exist; unreadable or malformed files throw. */
export async function readJson(file: string): Promise<Json | undefined> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (missing(error)) return undefined;
    throw new StoreReadError(file, error);
  }
  try {
    return JSON.parse(raw) as Json;
  } catch (error) {
    throw new StoreReadError(file, new Error(`not valid JSON: ${(error as Error).message}`));
  }
}

export async function optionalText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (missing(error)) return undefined;
    throw new StoreReadError(file, error);
  }
}

export async function jsonFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((name) => name.endsWith('.json')).sort();
  } catch (error) {
    if (missing(error)) return [];
    throw new StoreReadError(dir, error);
  }
}
