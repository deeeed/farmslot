// static-ui-response.ts: writes one file of the built UI, gzipped for clients that accept it.
import { createReadStream, type Stats } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

const gzipAsync = promisify(gzip);

const COMPRESSIBLE = new Set([
  '.html',
  '.js',
  '.mjs',
  '.css',
  '.json',
  '.map',
  '.svg',
  '.txt',
  '.webmanifest',
]);

/** Compressed bytes kept in memory: several builds of the UI. The oldest entry leaves first. */
const CACHE_LIMIT_BYTES = 32 * 1024 * 1024;

interface CompressedFile {
  version: string;
  body: Promise<Buffer>;
  bytes: number;
}

const compressed = new Map<string, CompressedFile>();
let cachedBytes = 0;

function forget(file: string): void {
  cachedBytes -= compressed.get(file)?.bytes ?? 0;
  compressed.delete(file);
}

/** One compression per file version, shared by the requests that wait for it. */
function gzipFile(file: string, stats: Stats): Promise<Buffer> {
  const version = `${stats.mtimeMs}:${stats.size}:${stats.ino}`;
  const held = compressed.get(file);
  if (held?.version === version) return held.body;
  forget(file);
  const entry: CompressedFile = {
    version,
    bytes: 0,
    body: readFile(file).then((source) => gzipAsync(source)),
  };
  compressed.set(file, entry);
  entry.body.then(
    (body) => {
      if (compressed.get(file) !== entry) return;
      entry.bytes = body.byteLength;
      cachedBytes += entry.bytes;
      for (const oldest of compressed.keys()) {
        if (cachedBytes <= CACHE_LIMIT_BYTES) break;
        forget(oldest);
      }
    },
    () => {
      // The request awaiting `body` reports the failure; the next request reads the file again.
      if (compressed.get(file) === entry) forget(file);
    },
  );
  return entry.body;
}

/** Whether `Accept-Encoding` admits gzip: named, or covered by `*`, with a weight above zero. */
export function acceptsGzip(header: string | string[] | undefined): boolean {
  const weights = new Map<string, number>();
  for (const part of String(header ?? '').split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    const weight = params.map((param) => /^\s*q=([\d.]+)\s*$/.exec(param)?.[1]).find(Boolean);
    weights.set(name.trim(), weight === undefined ? 1 : Number(weight));
  }
  return (weights.get('gzip') ?? weights.get('x-gzip') ?? weights.get('*') ?? 0) > 0;
}

/** Sends `file` with `headers`. HEAD gets the headers of its GET, and no body. */
export async function sendUiFile(
  req: IncomingMessage,
  res: ServerResponse,
  file: string,
  stats: Stats,
  headers: Record<string, string>,
): Promise<void> {
  const compressible = COMPRESSIBLE.has(extname(file).toLowerCase());
  // Added to what is there: the gateway already varies its answers by Origin.
  if (compressible) res.appendHeader('Vary', 'Accept-Encoding');
  if (compressible && acceptsGzip(req.headers['accept-encoding'])) {
    const body = await gzipFile(file, stats);
    res.writeHead(200, {
      ...headers,
      'Content-Encoding': 'gzip',
      'Content-Length': String(body.byteLength),
    });
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }
  res.writeHead(200, { ...headers, 'Content-Length': String(stats.size) });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = createReadStream(file);
  stream.on('error', (error) => {
    console.error(`[static-ui] read error ${file}: ${error.message}`);
    // The length is already promised, so only a broken connection tells the client it is short.
    res.destroy(error);
  });
  res.once('close', () => stream.destroy());
  stream.pipe(res);
}
