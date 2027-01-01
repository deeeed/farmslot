import { createReadStream, statSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';

import { type Command, Option } from 'commander';

import {
  isRecord,
  RUN_BUNDLE_IMPORT_HTTP_PATH,
  type RunBundleImportMode,
  type RunBundleImportResult,
} from '@farmslot/protocol';
import { importBundle, resolveFarmslotRoot } from '@farmslot/run-bundle';

import { bold, cyan, dim, green } from '../colors.js';
import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import type { GatewayClient } from '../gateway-client.js';
import { gatewayFetch } from '../gateway-errors.js';
import type { GatewayTarget } from '../gateway-profiles.js';
import { OutputContext } from '../output.js';
import { withProgress } from '../progress.js';

import { resolveRunsImportMode } from './runs-cli-options.js';

export interface UploadRunBundleOptions {
  target: Pick<GatewayTarget, 'url' | 'credential'>;
  client: Pick<GatewayClient, 'currentCredentials'>;
  bundlePath: string;
  mode: RunBundleImportMode;
  force?: boolean;
  fetchImpl?: typeof fetch;
}

type StreamingFetchInit = RequestInit & { duplex: 'half' };

export function buildRunBundleImportUrl(
  gatewayWsUrl: string,
  mode: RunBundleImportMode,
  force?: boolean,
): string {
  const parsed = new URL(gatewayWsUrl);
  if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
  else if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
  const basePath = parsed.pathname.replace(/\/ws\/?$/i, '').replace(/\/+$/u, '');
  parsed.pathname = `${basePath}${RUN_BUNDLE_IMPORT_HTTP_PATH}`;
  parsed.searchParams.set('mode', mode);
  if (force) parsed.searchParams.set('force', '1');
  else parsed.searchParams.delete('force');
  return parsed.toString();
}

async function parseErrorResponse(response: Response): Promise<Error> {
  const raw = await response.text();
  let parsed: Record<string, unknown> | undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (isRecord(value)) parsed = value;
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    // Non-JSON proxy or gateway error response: fall back to raw body text.
  }
  const message =
    (typeof parsed?.error === 'string' && parsed.error.trim()) ||
    (typeof parsed?.message === 'string' && parsed.message.trim()) ||
    raw.trim() ||
    `Gateway rejected bundle import (HTTP ${response.status})`;
  const error = new Error(message);
  if (typeof parsed?.code === 'string') {
    Object.assign(error, { code: parsed.code });
  }
  if (typeof parsed?.userAction === 'string') {
    Object.assign(error, { userAction: parsed.userAction });
  } else if (response.status === 401) {
    Object.assign(error, {
      userAction: 'Authenticate with `farmslot login` and retry the import.',
    });
  }
  return error;
}

/**
 * Stream a local `.farmrun` archive to the target gateway over authenticated HTTP.
 * Never buffers the archive in memory and retries once on 401 when a person session can refresh.
 */
export async function uploadRunBundleToGateway(
  options: UploadRunBundleOptions,
): Promise<RunBundleImportResult> {
  const resolvedPath = path.resolve(options.bundlePath);
  const stats = statSync(resolvedPath);
  if (!stats.isFile()) {
    throw new Error(`Not a regular file: ${options.bundlePath}`);
  }
  if (stats.size <= 0) {
    throw new Error(`Bundle archive is empty: ${options.bundlePath}`);
  }

  const url = buildRunBundleImportUrl(options.target.url, options.mode, options.force);
  const fetchFn = options.fetchImpl ?? gatewayFetch;

  const send = async (token: string | undefined): Promise<Response> => {
    const body: NonNullable<RequestInit['body']> = Readable.toWeb(
      createReadStream(resolvedPath),
    ) as NonNullable<RequestInit['body']>;
    const init: StreamingFetchInit = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(stats.size),
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body,
      duplex: 'half',
    };
    return fetchFn(url, init);
  };

  const credential = await options.client.currentCredentials();
  let response = await send(credential?.token);
  if (response.status === 401 && options.target.credential?.personSession) {
    const refreshed = await options.client.currentCredentials(true);
    if (refreshed?.token && refreshed.token !== credential?.token) {
      response = await send(refreshed.token);
    }
  }
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }
  return (await response.json()) as RunBundleImportResult;
}

interface ImportOptions {
  readOnly?: boolean;
  keepIds?: boolean;
  mode?: 'reference-only' | 'seed' | 'mirror';
  force?: boolean;
  root?: string;
  local?: boolean;
}

function resolveLocalRoot(root: string | undefined): string {
  return resolveFarmslotRoot(process.cwd(), {
    ...process.env,
    ...(root ? { FARMSLOT_ROOT: root } : {}),
  });
}

function printImportResult(
  output: OutputContext,
  result: RunBundleImportResult,
  mode: string,
  useGateway: boolean,
): void {
  output.write(
    `${green('Bundle imported')} ${bold(String(result.importedRunIds.length))} run(s) · ${dim(mode)}\n`,
  );
  for (const id of result.importedRunIds) {
    const note = result.existingRunIds?.includes(id)
      ? ` ${dim('already imported, nothing changed')}`
      : '';
    output.write(`  ${cyan(id)}${note}\n`);
  }
  if (result.packagePaths.length) {
    output.write(`  ${dim('packages')} ${result.packagePaths.join(', ')}\n`);
  }
  if (!useGateway) {
    output.write(
      `  ${dim('tip')} omit --local to import into the active gateway and refresh the live run list\n`,
    );
  }
}

export function registerRunsImportCommand(runs: Command): void {
  runs
    .command('import <bundlePath>')
    .description('Load a .farmrun bundle into the target gateway (or --local filesystem)')
    .option('--read-only', 'Packages + read-only run stubs; no relaunch or prior-run dispatch')
    .option('--keep-ids', 'Preserve original run IDs (disaster recovery; avoid in worktrees)')
    .option('--force', 'Allow --keep-ids to overwrite conflicting run IDs')
    .option('--local', 'Import directly into the local filesystem instead of the target gateway')
    .option(
      '--root <path>',
      'Farmslot repo root override for --local import (default: auto-detect)',
    )
    .addOption(
      new Option(
        '--mode <mode>',
        'Legacy: reference-only, seed, or mirror (scripts; prefer default and flags above)',
      ).hideHelp(),
    )
    .action(async (bundlePath: string, opts: ImportOptions, cmd: Command) => {
      const globals = cmd.optsWithGlobals();
      if (opts.local) {
        const output = new OutputContext(globals.json ?? false);
        const emit = createEmitter(output, cmd);
        try {
          if (globals.gateway || globals.url) {
            throw new Error('--local cannot be combined with --gateway or --url');
          }
          const mode = resolveRunsImportMode(opts);
          const label = `Importing ${path.basename(bundlePath)}`;
          // Archive extraction is synchronous; print a notice before starting it.
          const showNotice = !emit.machine && (process.stderr.isTTY ?? false);
          if (showNotice) process.stderr.write(`${label}…`);
          let result: RunBundleImportResult;
          try {
            result = await importBundle({
              farmslotRoot: resolveLocalRoot(opts.root),
              bundlePath: path.resolve(bundlePath),
              mode,
              force: opts.force,
            });
          } finally {
            if (showNotice) process.stderr.write('\r\x1b[K');
          }
          if (emit.machine) emit.ok(result);
          else printImportResult(output, result, mode, false);
        } catch (err) {
          emit.fail(err);
        }
        return;
      }

      if (!opts.local && opts.root) {
        const output = new OutputContext(globals.json ?? false);
        const emit = createEmitter(output, cmd);
        emit.fail(
          Object.assign(
            new Error(
              '--root requires --local; pass --local --root <path> for local filesystem import',
            ),
            {
              userAction:
                'Re-run with `--local --root <path>`, or omit `--root` to upload to the target gateway.',
            },
          ),
        );
        return;
      }

      const { client, output, target } = resolveContext(cmd, { allowGatewayUrl: true });
      const emit = createEmitter(output, cmd);
      try {
        const mode = resolveRunsImportMode(opts);
        const label = `Uploading and importing ${path.basename(bundlePath)}`;
        const result = await withProgress(
          label,
          () =>
            uploadRunBundleToGateway({
              target,
              client,
              bundlePath,
              mode,
              force: opts.force,
            }),
          !emit.machine,
        );
        if (emit.machine) emit.ok(result);
        else printImportResult(output, result, mode, true);
      } catch (err) {
        emit.fail(err);
        return;
      }
    });
}
