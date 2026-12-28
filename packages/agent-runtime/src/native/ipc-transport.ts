import { connect } from 'node:net';

import { NATIVE_SESSION_COMMAND_SUPERSEDED } from '@farmslot/protocol';

import { RUNNER_AUTH_REQUIRED_CODE } from './auth-error.js';
import { NATIVE_HOST_REPLY_UNKNOWN, NATIVE_HOST_VERSION_SKEW } from './host-unavailable.js';
import type { HostIdentity, HostRequest } from './ipc.js';
import { NATIVE_WORKER_COMPACT } from './worker-launch.js';

function unknownReplyError(message: string, cause?: unknown): Error {
  return Object.assign(new Error(message), {
    code: NATIVE_HOST_REPLY_UNKNOWN,
    ...(cause !== undefined ? { cause } : {}),
  });
}

function decodeHostReply(raw: string): Record<string, unknown> {
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected JSON object');
  }
  return parsed as Record<string, unknown>;
}

/**
 * Collects a socket's bytes up to `limit`, decoding once at the end. Re-measuring an
 * accumulated string on every chunk is quadratic and blocked the gateway for seconds on large
 * list replies.
 */
export function collectBoundedUtf8(limit: number, overflow: () => void) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  return {
    push(chunk: Buffer): void {
      bytes += chunk.length;
      if (bytes > limit) overflow();
      else chunks.push(chunk);
    },
    text: (): string => Buffer.concat(chunks, bytes).toString('utf8'),
  };
}

function buildHostError(result: Record<string, unknown>): Error {
  const errorCode = result.errorCode;
  const preserveCode =
    errorCode === 'NOT_FOUND' ||
    errorCode === 'ALREADY_CONSUMED' ||
    errorCode === 'INVALID_PARAMS' ||
    errorCode === 'NATIVE_SESSION_BUSY' ||
    errorCode === NATIVE_SESSION_COMMAND_SUPERSEDED ||
    errorCode === NATIVE_HOST_VERSION_SKEW ||
    errorCode === RUNNER_AUTH_REQUIRED_CODE;
  return Object.assign(
    new Error(String(result.error)),
    preserveCode
      ? {
          code: errorCode,
          ...(typeof result.userAction === 'string' ? { userAction: result.userAction } : {}),
        }
      : {},
  );
}

/** One attempt only. A lost or truncated reply never causes an implicit mutation retry. */
export function requestHost<T>(host: HostIdentity, request: HostRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    const socket = connect(host.socket);
    const received = collectBoundedUtf8(8 * 1024 * 1024, () =>
      socket.destroy(unknownReplyError('Native host reply exceeds limit')),
    );
    let sent = false;
    socket.setTimeout(request.method === NATIVE_WORKER_COMPACT ? 180_000 : 45_000, () =>
      socket.destroy(unknownReplyError('Native host reply timed out; mutation outcome is unknown')),
    );
    socket.on('error', (error) => {
      const hasUnknownCode =
        error instanceof Error &&
        'code' in error &&
        (error as { code?: unknown }).code === NATIVE_HOST_REPLY_UNKNOWN;
      reject(
        sent && !hasUnknownCode
          ? unknownReplyError(
              `Native host connection failed after send; mutation outcome is unknown (${error.message})`,
              error,
            )
          : error,
      );
    });
    socket.on('connect', () => {
      sent = true;
      socket.end(`${JSON.stringify({ token: host.token, request })}\n`);
    });
    socket.on('data', (chunk: Buffer) => received.push(chunk));
    socket.on('end', () => {
      let result: Record<string, unknown>;
      try {
        result = decodeHostReply(received.text());
      } catch (error) {
        reject(
          unknownReplyError('Native host reply was truncated; mutation outcome is unknown', error),
        );
        return;
      }
      if (typeof result.error === 'string') {
        reject(buildHostError(result));
        return;
      }
      resolve(result.value as T);
    });
  });
}
