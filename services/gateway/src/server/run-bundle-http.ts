// Authenticated streaming HTTP upload endpoint for `POST /api/run-bundles/import`.
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  isRunBundleImportMode,
  RUN_BUNDLE_IMPORT_HTTP_PATH,
  type RunBundleImportMode,
  type RunBundleImportParams,
  type RunBundleImportResult,
} from '@farmslot/protocol';
import { RunBundleCapacityError, runBundleRetentionSettings } from '@farmslot/run-bundle';

import { reportGatewayWarning } from '../chat/copilot-observer.js';
import { assertHeavyWriteRoom, HeavyWriteRefusedError } from '../core/heavy-write-room.js';
import { GatewayMethodError } from '../core/method-error.js';
import { runBundleImport } from '../methods/run-bundle.js';
import { runBundleHome } from '../run-completion/retained-artifacts.js';
import { authorizeHttpRequest, type GatewayAuthRuntime } from '../security/auth.js';

export class RunBundleUploadHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RunBundleUploadHttpError';
  }
}

export interface RunBundleImportHttpDeps {
  env?: NodeJS.ProcessEnv;
  maxBytes?: number;
  tempRoot?: string;
  assertWriteRoom?: (dir: string, env?: NodeJS.ProcessEnv, copyBytes?: number) => Promise<void>;
  importHandler?: (params: RunBundleImportParams) => Promise<RunBundleImportResult>;
}

export function isRunBundleImportHttpRoute(reqUrl: string | undefined): boolean {
  if (!reqUrl) return false;
  const queryStart = reqUrl.indexOf('?');
  const pathname = queryStart >= 0 ? reqUrl.slice(0, queryStart) : reqUrl;
  return pathname === RUN_BUNDLE_IMPORT_HTTP_PATH;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(payload));
}

function parseImportQuery(reqUrl: string | undefined): {
  mode: RunBundleImportMode;
  force: boolean;
} {
  const query = new URLSearchParams(reqUrl?.split('?', 2)[1] ?? '');
  const rawMode = query.get('mode');
  let mode: RunBundleImportMode = 'seed';
  if (rawMode !== null && rawMode !== '') {
    if (!isRunBundleImportMode(rawMode)) {
      throw new RunBundleUploadHttpError(
        400,
        'INVALID_IMPORT_MODE',
        `Invalid import mode "${rawMode}". Expected reference-only, seed, or mirror.`,
      );
    }
    mode = rawMode;
  }
  const rawForce = query.get('force');
  let force = false;
  if (rawForce !== null && rawForce !== '') {
    if (rawForce === '1' || rawForce === 'true') force = true;
    else if (rawForce === '0' || rawForce === 'false') force = false;
    else {
      throw new RunBundleUploadHttpError(
        400,
        'INVALID_FORCE_FLAG',
        `Invalid force flag "${rawForce}". Expected 1, true, 0, or false.`,
      );
    }
  }
  return { mode, force };
}

function resolveMaxUploadBytes(deps: RunBundleImportHttpDeps): number {
  if (deps.maxBytes !== undefined) return deps.maxBytes;
  const rawEnv = (deps.env ?? process.env).FARMSLOT_RUN_BUNDLE_IMPORT_MAX_BYTES?.trim();
  if (rawEnv) {
    const parsed = Number(rawEnv);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return runBundleRetentionSettings(runBundleHome()).policy.maxBundleBytes;
}

/** Stream the archive upload directly to disk while enforcing `maxBytes` without buffering. */
export async function streamBundleUploadToFile(
  req: IncomingMessage,
  filePath: string,
  maxBytes: number,
): Promise<number> {
  if (req.aborted || req.destroyed) {
    throw new RunBundleUploadHttpError(400, 'UPLOAD_ABORTED', 'Bundle upload was aborted.');
  }
  if (req.readableEnded) return 0;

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
          new RunBundleUploadHttpError(
            413,
            'PAYLOAD_TOO_LARGE',
            `Bundle archive exceeds maximum allowed upload size of ${maxBytes} bytes.`,
          ),
        );
        return;
      }
      if (!out.write(buf)) req.pause();
    };

    const onEnd = () => {
      if (!settled) out.end();
    };

    const onOutClose = () => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolveBytes(totalBytes);
    };

    const onReqError = (err: Error) =>
      fail(
        new RunBundleUploadHttpError(
          400,
          'UPLOAD_READ_ERROR',
          `Failed to read bundle upload stream: ${err.message}`,
        ),
      );
    const onAborted = () =>
      fail(new RunBundleUploadHttpError(400, 'UPLOAD_ABORTED', 'Bundle upload was aborted.'));
    const onReqClose = () => {
      if (!settled && !req.complete) {
        fail(
          new RunBundleUploadHttpError(
            400,
            'UPLOAD_ABORTED',
            'Bundle upload connection closed early.',
          ),
        );
      }
    };
    const onOutError = (err: Error) =>
      fail(
        new RunBundleUploadHttpError(
          500,
          'TEMP_WRITE_ERROR',
          `Failed to stage bundle upload: ${err.message}`,
        ),
      );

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

function sendImportError(res: ServerResponse, err: unknown): void {
  if (err instanceof RunBundleUploadHttpError) {
    sendJson(res, err.status, { error: err.message, code: err.code });
    return;
  }
  if (err instanceof HeavyWriteRefusedError) {
    sendJson(res, 507, { error: err.message, code: 'HEAVY_WRITE_REFUSED' });
    return;
  }
  if (err instanceof RunBundleCapacityError) {
    sendJson(res, 507, { error: err.message, code: 'RUN_BUNDLE_CAPACITY' });
    return;
  }
  if (err instanceof GatewayMethodError) {
    const status = err.code === 'AUTH_FORBIDDEN' ? 403 : 400;
    sendJson(res, status, {
      error: err.message,
      code: err.code,
      ...(err.userAction ? { userAction: err.userAction } : {}),
    });
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  sendJson(res, 400, { error: message, code: 'RUN_BUNDLE_IMPORT_FAILED' });
}

/** Runs `use` with a private temp upload directory that is removed before answering the client. */
async function withTempUploadDir<T>(
  tempRoot: string | undefined,
  use: (dir: string) => Promise<T>,
): Promise<T> {
  const tempDir = await mkdtemp(path.join(tempRoot ?? os.tmpdir(), 'farmslot-run-bundle-'));
  try {
    return await use(tempDir);
  } finally {
    await rm(tempDir, { recursive: true, force: true, maxRetries: 2 }).catch((cause: unknown) => {
      // Surface cleanup failure via gateway warnings without turning a committed import into an
      // error that encourages callers to replay.
      const reason = cause instanceof Error ? cause.message : String(cause);
      console.error(`[run-bundle-http] failed to remove temp directory ${tempDir}: ${reason}`);
      reportGatewayWarning(
        'run-bundle-http.cleanup',
        `Failed to remove staged run-bundle upload directory ${tempDir}: ${reason}`,
      );
    });
  }
}

export async function serveRunBundleImportHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: GatewayAuthRuntime,
  deps: RunBundleImportHttpDeps = {},
): Promise<void> {
  if (
    await authorizeHttpRequest({
      runtime,
      req,
      res,
      resource: 'run-bundle-import',
      headerOnly: true,
    })
  ) {
    await handleRunBundleImportHttpRequest(req, res, deps);
  }
}
export async function handleRunBundleImportHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: RunBundleImportHttpDeps = {},
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, {
      error: `Use POST ${RUN_BUNDLE_IMPORT_HTTP_PATH} with a .farmrun archive body.`,
      code: 'METHOD_NOT_ALLOWED',
    });
    return;
  }

  let mode: RunBundleImportMode;
  let force: boolean;
  let maxBytes: number;
  let declaredBytes: number;
  try {
    ({ mode, force } = parseImportQuery(req.url));
    maxBytes = resolveMaxUploadBytes(deps);
    declaredBytes = Number.parseInt(req.headers['content-length'] ?? '', 10);
    if (Number.isFinite(declaredBytes)) {
      if (declaredBytes > maxBytes) {
        throw new RunBundleUploadHttpError(
          413,
          'PAYLOAD_TOO_LARGE',
          `Bundle archive exceeds maximum allowed upload size of ${maxBytes} bytes.`,
        );
      }
      if (declaredBytes <= 0) {
        throw new RunBundleUploadHttpError(400, 'EMPTY_BUNDLE', 'Bundle archive payload is empty.');
      }
    }
    const uploadRoot = deps.tempRoot ?? os.tmpdir();
    const checkRoom = deps.assertWriteRoom ?? assertHeavyWriteRoom;
    await checkRoom(
      uploadRoot,
      deps.env ?? process.env,
      Number.isFinite(declaredBytes) ? declaredBytes : maxBytes,
    );
  } catch (err) {
    sendImportError(res, err);
    return;
  }

  try {
    const result = await withTempUploadDir(deps.tempRoot, async (tempDir) => {
      const stagedPath = path.join(tempDir, 'upload.farmrun');
      const receivedBytes = await streamBundleUploadToFile(req, stagedPath, maxBytes);
      if (receivedBytes <= 0) {
        throw new RunBundleUploadHttpError(400, 'EMPTY_BUNDLE', 'Bundle archive payload is empty.');
      }
      const importFn = deps.importHandler ?? runBundleImport;
      return importFn({
        bundlePath: stagedPath,
        mode,
        force: force || undefined,
      });
    });
    sendJson(res, 200, result);
  } catch (err) {
    sendImportError(res, err);
  }
}
