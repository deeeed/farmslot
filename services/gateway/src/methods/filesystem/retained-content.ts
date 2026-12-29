// methods/filesystem/retained-content.ts — sends one retained artifact, whose bytes never change
// under its hash: 304 to a client that holds it, gzip for text, byte ranges for the rest.
import type { FileHandle } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';

import { acceptsGzip } from '../static-ui-response.js';

import {
  byteServingHeaders,
  serveBufferWithRange,
  serveLocalFileWithRange,
} from './range-serving.js';

/** By name: reports and logs have no text type in `mimeForPath`, which serves them as downloads. */
const TEXT = new Set(
  (
    '.json .jsonl .ndjson .har .map .txt .log .md .html .css .js .mjs .cjs .ts .tsx ' +
    '.svg .xml .csv .tsv .yaml .yml .diff .patch'
  ).split(' '),
);
/** Below one network packet, compressing saves nothing. */
const MIN_GZIP_BYTES = 1024;

type RetainedContent = {
  /** Decides whether the content is text. */
  name: string;
  mime: string;
  sha256?: string;
  cacheControl?: string;
} & ({ body: Buffer } | { open(): Promise<FileHandle>; bytes: number });

/** Whether `If-None-Match` names this content, in whichever encoding the client was sent it. */
export function holdsContent(header: string | undefined, sha256: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  // Read as quoted tags: a tag may itself hold a comma or a star.
  return [...header.matchAll(/"([^"]*)"/g)].some(([, tag]) => tag === sha256);
}

/** Call once the reader is authorized: a 304 confirms that the content exists. */
export async function serveRetainedContent(
  req: IncomingMessage,
  res: ServerResponse,
  content: RetainedContent,
): Promise<void> {
  const { mime, sha256, cacheControl = 'no-cache' } = content;
  const body = 'body' in content ? content.body : undefined;
  const bytes = 'body' in content ? content.body.length : content.bytes;
  const text = TEXT.has(path.extname(content.name).toLowerCase()) && bytes >= MIN_GZIP_BYTES;
  // Added to what is there: the gateway already varies its answers by Origin.
  if (text) res.appendHeader('Vary', 'Accept-Encoding');
  // A range counts bytes of the file itself, so it is never compressed.
  const gzip = text && !req.headers.range && acceptsGzip(req.headers['accept-encoding']);
  // Weak when compressed: the same content, but not the same bytes.
  if (sha256) res.setHeader('ETag', `${gzip ? 'W/' : ''}"${sha256}"`);
  if (sha256 && holdsContent(req.headers['if-none-match'], sha256)) {
    res.writeHead(304, { 'Cache-Control': cacheControl });
    res.end();
    return;
  }
  const handle = 'body' in content ? undefined : await content.open();
  // The client can disconnect while its entry and file are awaited.
  if (res.destroyed) {
    await handle?.close();
    return;
  }
  if (gzip) {
    const { 'Content-Length': _length, ...headers } = byteServingHeaders(mime, bytes);
    res.writeHead(200, {
      ...headers,
      'Cache-Control': cacheControl,
      'Accept-Ranges': 'none',
      'Content-Encoding': 'gzip',
    });
    // The stream closes the handle. A read error or a client that left rejects, and the caller
    // ends the connection, which is what tells the client that the body is short.
    const source = handle?.createReadStream() ?? Readable.from([body]);
    await pipeline(source, createGzip(), res);
    return;
  }
  if (body) {
    serveBufferWithRange(req, res, body, mime);
    return;
  }
  if (!handle) return;
  try {
    // The range helper owns the handle once it streams.
    serveLocalFileWithRange(req, res, handle, mime, bytes, cacheControl);
  } catch (error) {
    await handle.close();
    throw error;
  }
}
