import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * What an evidence sink needs from its storage. An S3 adapter implements these two over
 * `HeadObject` and `PutObject`; keys never start with `/` and never hold `..`.
 */
export interface EvidenceObjectStore {
  has(key: string): Promise<boolean>;
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
}

const REQUEST_TIMEOUT_MS = 60_000;

/** A folder any static host can serve, or a browser can open directly. */
export function directoryStore(
  root: string,
): EvidenceObjectStore & { fileUrl(key: string): string } {
  const file = (key: string) => path.join(root, ...key.split('/'));
  return {
    fileUrl: (key) => pathToFileURL(file(key)).href,
    async has(key) {
      try {
        return (await stat(file(key))).isFile();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
    },
    async put(key, bytes) {
      const target = file(key);
      await mkdir(path.dirname(target), { recursive: true });
      // Rename, so a reader or a second publish never meets a half-written object.
      const partial = `${target}.${randomUUID()}.partial`;
      try {
        await writeFile(partial, bytes);
        await rename(partial, target);
      } finally {
        await rm(partial, { force: true });
      }
    },
  };
}

/** `HEAD` and `PUT <base>/<key>` with a bearer credential, which no error message repeats. */
export function httpStore(base: string, credential: string): EvidenceObjectStore {
  const root = base.endsWith('/') ? base : `${base}/`;
  const request = async (method: 'HEAD' | 'PUT', key: string, init: RequestInit = {}) => {
    const response = await fetch(`${root}${key}`, {
      ...init,
      method,
      headers: { ...init.headers, authorization: `Bearer ${credential}` },
      // A redirect would carry evidence to an address the project did not configure.
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await response.body?.cancel();
    return response;
  };
  const refuse = (method: string, key: string, status: number): never => {
    throw Object.assign(new Error(`The evidence sink answered ${status} to ${method} ${key}.`), {
      code: 'EVIDENCE_SINK_REFUSED',
    });
  };
  return {
    async has(key) {
      const response = await request('HEAD', key);
      if (response.status === 404) return false;
      return response.ok || refuse('HEAD', key, response.status);
    },
    async put(key, bytes, contentType) {
      const response = await request('PUT', key, {
        body: Uint8Array.from(bytes),
        headers: { 'content-type': contentType },
      });
      if (!response.ok) refuse('PUT', key, response.status);
    },
  };
}
