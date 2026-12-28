// Bounded downloads of release files.
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';

import { fetchTrusted } from './update-assets.mjs';

export const MAX_ZIP_BYTES = 512 * 1024 * 1024;
export const MAX_CHECKSUMS_BYTES = 64 * 1024;
export const STALL_TIMEOUT_MS = 30_000;

/**
 * Download `url` to the new file `path` and return its SHA-256. Fails when the server sends nothing
 * for `stallTimeoutMs`, when the file is larger than `maxBytes`, or when it is cut short.
 */
export async function downloadFile(
  url,
  path,
  {
    maxBytes,
    signal,
    stallTimeoutMs = STALL_TIMEOUT_MS,
    allowLoopbackHttp = false,
    onProgress = () => {},
  },
) {
  const stall = new AbortController();
  const timer = setTimeout(
    () => stall.abort(new Error('The update download stalled. Try again.')),
    stallTimeoutMs,
  );
  const signals = signal ? [signal, stall.signal] : [stall.signal];
  let file;
  try {
    const response = await fetchTrusted(url, {
      allowLoopbackHttp,
      signal: AbortSignal.any(signals),
      headers: {
        Accept: 'application/octet-stream',
        // The size check compares received bytes with Content-Length.
        'Accept-Encoding': 'identity',
        'User-Agent': 'Farmslot-Desktop',
      },
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`The update download returned HTTP ${response.status}.`);
    }
    const total = Number(response.headers.get('content-length')) || null;
    const tooLarge = () => new Error(`The update is larger than the ${maxBytes} byte limit.`);
    if (total > maxBytes) {
      await response.body.cancel();
      throw tooLarge();
    }
    file = await open(path, 'wx', 0o600);
    const hash = createHash('sha256');
    let received = 0;
    for await (const chunk of response.body) {
      timer.refresh();
      received += chunk.byteLength;
      if (received > maxBytes) throw tooLarge();
      hash.update(chunk);
      await file.writeFile(chunk);
      onProgress({ received, total });
    }
    if (total !== null && received !== total) throw new Error('The update download was cut short.');
    return hash.digest('hex');
  } finally {
    clearTimeout(timer);
    await file?.close();
  }
}
