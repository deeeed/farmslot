import { createWriteStream } from 'node:fs';
import type { IncomingMessage } from 'node:http';

import { VoiceSttHttpError } from './stt-error.js';

/**
 * Stream the HTTP request body directly to a temp file while enforcing `maxBytes`.
 * Never buffers the full upload in memory before enforcing the cap.
 */
export async function streamRequestBodyToFile(
  req: IncomingMessage,
  filePath: string,
  maxBytes: number,
): Promise<number> {
  if (req.aborted || req.destroyed) {
    throw new VoiceSttHttpError(400, 'UPLOAD_ABORTED', 'Audio upload was aborted by the client.');
  }
  if (req.readableEnded) {
    return 0;
  }

  return new Promise<number>((resolveBytes, reject) => {
    const out = createWriteStream(filePath, { flags: 'wx', mode: 0o600 });
    let totalBytes = 0;
    let settled = false;

    const cleanupListeners = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onReqError);
      req.off('aborted', onAborted);
      req.off('close', onReqClose);
      out.off('close', onOutClose);
      out.off('drain', onOutDrain);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      req.pause();
      // The caller removes the directory next; an open still pending would fail unheard.
      out.once('close', () => reject(error));
      out.destroy();
    };

    const onOutDrain = () => {
      if (!settled) req.resume();
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        fail(
          new VoiceSttHttpError(
            413,
            'PAYLOAD_TOO_LARGE',
            `Audio payload exceeds maximum allowed size of ${maxBytes} bytes.`,
            { maxBytes },
          ),
        );
        return;
      }
      if (!out.write(buf)) {
        req.pause();
      }
    };

    const onEnd = () => {
      if (settled) return;
      out.end();
    };

    const onOutClose = () => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolveBytes(totalBytes);
    };

    const onReqError = (err: Error) => {
      fail(
        new VoiceSttHttpError(
          400,
          'UPLOAD_READ_ERROR',
          `Failed to read audio stream: ${err.message}`,
        ),
      );
    };

    const onAborted = () => {
      fail(new VoiceSttHttpError(400, 'UPLOAD_ABORTED', 'Audio upload was aborted by the client.'));
    };

    const onReqClose = () => {
      if (!settled && !req.complete) {
        fail(new VoiceSttHttpError(400, 'UPLOAD_ABORTED', 'Audio upload connection closed early.'));
      }
    };

    const onOutError = (err: Error) => {
      fail(
        new VoiceSttHttpError(
          500,
          'TEMP_WRITE_ERROR',
          `Failed to stage audio upload: ${err.message}`,
        ),
      );
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onReqError);
    req.on('aborted', onAborted);
    req.on('close', onReqClose);
    out.on('error', onOutError);
    out.on('close', onOutClose);
    out.on('drain', onOutDrain);
  });
}
