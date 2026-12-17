// clip.ts — `farmslot drop` (alias `farmslot clip`): push copy-ready text, links, or sandboxed artifacts to Farmslot Drops.
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import type { Command } from 'commander';

import {
  type ClipPushResult,
  DROP_ARTIFACT_MAX_BYTES,
  DROP_TAGS_MAX_COUNT,
  DROP_TEXT_MAX_BYTES,
  dropArtifactContentTypeForFileName,
  type DropItem,
  dropLinkUrl,
  type DropPushParams,
  type DropPushResult,
  type DropSourceKind,
  dropViewerPath,
  dropViewHash,
  isDropSourceKind,
  isValidDropSlug,
  isValidDropTag,
  Methods,
} from '@farmslot/protocol';

import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import { withNativeSessionClaim } from '../native-session-attribution.js';

export interface DropOptions {
  text?: string;
  link?: string;
  file?: string;
  label?: string;
  slug?: string;
  tag?: string[];
  source?: string;
  sourceKind?: string;
}
export type ClipOptions = DropOptions;

export interface ResolvedDropAttribution {
  source?: string;
  sourceKind?: DropSourceKind;
}
export type ResolvedClipAttribution = ResolvedDropAttribution;

function dropError(message: string, userAction: string): Error {
  return Object.assign(new Error(message), { code: 'INVALID_DROP', userAction });
}

/** Reads stdin up to one byte past the cap, so an oversized pipe fails without buffering it all. */
export async function readDropStdin(stdin: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stdin) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    chunks.push(buffer);
    bytes += buffer.byteLength;
    if (bytes > DROP_TEXT_MAX_BYTES) break;
  }
  return Buffer.concat(chunks).toString('utf8');
}
export const readClipStdin = readDropStdin;

function readDropArtifactFile(filePath: string): {
  contentBase64: string;
  contentType: string;
  fileName: string;
} {
  const resolved = path.resolve(filePath);
  const fileName = path.basename(resolved);
  const contentType = dropArtifactContentTypeForFileName(fileName);
  if (!contentType) {
    throw dropError(
      `Unsupported artifact file extension: ${fileName}`,
      'Supported extensions: .html, .htm, .svg, .md, .png, .jpg, .jpeg, .webp.',
    );
  }
  let stat;
  try {
    stat = statSync(resolved);
  } catch (err) {
    throw dropError(
      `Cannot read file "${filePath}": ${(err as Error).message}`,
      'Check that the file exists and is readable.',
    );
  }
  if (!stat.isFile()) {
    throw dropError(`Not a regular file: ${filePath}`, 'Pass a regular file path to --file.');
  }
  if (stat.size === 0) {
    throw dropError(
      `Artifact file is empty: ${filePath}`,
      'Write content to the file before dropping.',
    );
  }
  if (stat.size > DROP_ARTIFACT_MAX_BYTES) {
    throw dropError(
      `Artifact file is ${stat.size} bytes; the limit is ${DROP_ARTIFACT_MAX_BYTES} bytes`,
      'Reduce the file size below 5 MiB or link to it instead.',
    );
  }
  const bytes = readFileSync(resolved);
  if (bytes.byteLength > DROP_ARTIFACT_MAX_BYTES) {
    throw dropError(
      `Artifact file is ${bytes.byteLength} bytes; the limit is ${DROP_ARTIFACT_MAX_BYTES} bytes`,
      'Reduce the file size below 5 MiB or link to it instead.',
    );
  }
  return {
    contentBase64: bytes.toString('base64'),
    contentType,
    fileName,
  };
}

function normalizeTags(rawTags: string[] | undefined): string[] | undefined {
  if (!rawTags || rawTags.length === 0) return undefined;
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawTags) {
    const tag = raw.trim().toLowerCase();
    if (!tag) continue;
    if (!isValidDropTag(tag)) {
      throw dropError(
        `Invalid tag "${raw}"`,
        'Use short lowercase slugs matching [a-z0-9][a-z0-9._-]{0,31}.',
      );
    }
    if (!seen.has(tag)) {
      seen.add(tag);
      deduped.push(tag);
    }
  }
  if (deduped.length > DROP_TAGS_MAX_COUNT) {
    throw dropError(
      `Too many tags (${deduped.length}); maximum is ${DROP_TAGS_MAX_COUNT}`,
      `Pass at most ${DROP_TAGS_MAX_COUNT} --tag values.`,
    );
  }
  return deduped.length > 0 ? deduped : undefined;
}

function normalizeSlug(rawSlug: string | undefined): string | undefined {
  if (rawSlug === undefined) return undefined;
  const slug = rawSlug.trim();
  if (!slug) return undefined;
  if (!isValidDropSlug(slug)) {
    throw dropError(
      `Invalid slug "${rawSlug}"`,
      'Use lowercase letters, digits, and hyphens: [a-z0-9][a-z0-9-]{0,63}.',
    );
  }
  return slug;
}

/**
 * Resolve drop source and sourceKind attribution:
 * explicit CLI flags win -> FARMSLOT_SESSION_LABEL / FARMSLOT_RUN_ID -> tmux session -> 'cli'.
 */
export function resolveDropAttribution(
  options: Pick<DropOptions, 'source' | 'sourceKind'>,
  env: NodeJS.ProcessEnv = process.env,
  detectTmuxSession: () => string | undefined = tmuxSession,
): ResolvedDropAttribution {
  const explicitSource = options.source?.trim() || undefined;
  let explicitKind: DropSourceKind | undefined;
  if (options.sourceKind !== undefined) {
    const trimmed = options.sourceKind.trim();
    if (!isDropSourceKind(trimmed)) {
      throw dropError(
        `Invalid --source-kind "${options.sourceKind}"`,
        'Use one of: tmux, copilot, worker, cli.',
      );
    }
    explicitKind = trimmed;
  }

  let detectedSource: string | undefined;
  let detectedKind: DropSourceKind | undefined;
  const sessionLabel = env.FARMSLOT_SESSION_LABEL?.trim();
  const runId = env.FARMSLOT_RUN_ID?.trim();
  const slotId = env.FARMSLOT_SLOT_ID?.trim();
  if (sessionLabel) {
    detectedSource = sessionLabel;
    detectedKind = runId ? 'worker' : 'copilot';
  } else if (runId) {
    detectedSource = slotId || runId;
    detectedKind = 'worker';
  } else {
    const tmux = detectTmuxSession();
    if (tmux) {
      detectedSource = tmux;
      detectedKind = 'tmux';
    } else {
      detectedKind = 'cli';
    }
  }

  const source = explicitSource ?? detectedSource;
  const sourceKind = explicitKind ?? detectedKind;
  return {
    ...(source ? { source } : {}),
    ...(sourceKind ? { sourceKind } : {}),
  };
}
export const resolveClipAttribution = resolveDropAttribution;

/** Convert a gateway WebSocket URL (`ws://...` or `wss://...`) into its HTTP(S) origin base. */
export function gatewayHttpBaseFromWsUrl(wsUrl: string): string {
  const trimmed = wsUrl.trim();
  const httpUrl = trimmed.replace(/^ws:\/\//i, 'http://').replace(/^wss:\/\//i, 'https://');
  return httpUrl.replace(/\/ws\/?$/i, '').replace(/\/+$/u, '');
}

export function dropPushParams(
  options: DropOptions,
  stdinText: string | undefined,
  attribution?: string | ResolvedDropAttribution,
): DropPushParams {
  const resolvedAttribution: ResolvedDropAttribution =
    typeof attribution === 'string' ? { source: attribution } : (attribution ?? {});
  const source = options.source?.trim() || resolvedAttribution.source;
  const sourceKind =
    options.sourceKind !== undefined
      ? (() => {
          const trimmed = options.sourceKind.trim();
          if (!isDropSourceKind(trimmed)) {
            throw dropError(
              `Invalid --source-kind "${options.sourceKind}"`,
              'Use one of: tmux, copilot, worker, cli.',
            );
          }
          return trimmed;
        })()
      : resolvedAttribution.sourceKind;
  const tags = normalizeTags(options.tag);
  const slug = normalizeSlug(options.slug);

  if (options.file !== undefined) {
    if (options.link !== undefined) {
      throw dropError('--file cannot be combined with --link', 'Pass either --file or --link.');
    }
    const artifact = readDropArtifactFile(options.file);
    const caption = options.text?.trim() || options.label?.trim() || artifact.fileName;
    if (Buffer.byteLength(caption, 'utf8') > DROP_TEXT_MAX_BYTES) {
      throw dropError(
        `Drop caption is over the ${DROP_TEXT_MAX_BYTES}-byte limit`,
        'Use a shorter --text caption.',
      );
    }
    return {
      kind: 'artifact',
      text: caption,
      artifact,
      ...(options.label ? { label: options.label } : {}),
      ...(source ? { source } : {}),
      ...(sourceKind ? { sourceKind } : {}),
      ...(tags ? { tags } : {}),
      ...(slug ? { slug } : {}),
    };
  }

  if (options.link !== undefined && (options.text !== undefined || stdinText !== undefined))
    throw dropError('--link takes no other text', 'Pass either --link <url> or --text/stdin.');
  const kind = options.link !== undefined ? 'link' : 'text';
  const text = options.link ?? options.text ?? stdinText;
  if (text === undefined || !text.trim())
    throw dropError(
      'Nothing to drop',
      'Pass --file <path>, --text "...", --link <url>, or pipe text on stdin.',
    );
  if (kind === 'link' && !dropLinkUrl(text))
    throw dropError(
      `Not an http(s) or Farmslot URL: ${text}`,
      'Pass one full http(s) or Farmslot URL to --link.',
    );
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > DROP_TEXT_MAX_BYTES)
    throw dropError(
      `Drop text is over the ${DROP_TEXT_MAX_BYTES}-byte limit`,
      'Drop a shorter excerpt, or link to the full text.',
    );
  return {
    text,
    ...(kind === 'link' ? { kind } : {}),
    ...(options.label ? { label: options.label } : {}),
    ...(source ? { source } : {}),
    ...(sourceKind ? { sourceKind } : {}),
    ...(tags ? { tags } : {}),
    ...(slug ? { slug } : {}),
  };
}
export const clipPushParams = dropPushParams;

/**
 * tmux arguments that name this pane's session. Claude workers start without a
 * default-socket TMUX (so iTerm's agent hook exits), so TMUX_PANE alone also counts.
 */
export function tmuxSessionArgs(env: NodeJS.ProcessEnv): string[] | undefined {
  const pane = env.TMUX_PANE && /^%\d+$/.test(env.TMUX_PANE) ? env.TMUX_PANE : undefined;
  if (!env.TMUX && !pane) return undefined;
  return ['display-message', '-p', ...(pane ? ['-t', pane] : []), '#S'];
}

/**
 * The tmux session this command runs in, so a drop says which lane sent it. The source is only
 * a label: when tmux cannot answer (no binary, a stale socket) the drop is sent without one.
 */
function tmuxSession(): string | undefined {
  const args = tmuxSessionArgs(process.env);
  if (!args) return undefined;
  const result = spawnSync('tmux', args, { encoding: 'utf8' });
  if (result.error || result.status !== 0) return undefined;
  return result.stdout.trim() || undefined;
}

function collectTag(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/** True when an older gateway rejects `drop.push` as an unknown/unimplemented RPC method. */
export function isDropPushUnsupportedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = 'code' in err && typeof err.code === 'string' ? err.code : '';
  if (code === 'METHOD_NOT_FOUND' || code === 'UNKNOWN_METHOD') {
    return true;
  }
  if (code) return false;
  const message = err instanceof Error ? err.message : String(err);
  return /^unknown method:\s*drop\.push$/i.test(message.trim());
}

export interface DropPushDispatchResult {
  result: DropPushResult | ClipPushResult;
  item: DropItem;
  usedLegacyClipPush: boolean;
}

/**
 * Push a drop via canonical `drop.push`, automatically falling back to `clip.push` when talking
 * to an older gateway that predates the Drops rename.
 */
export async function pushDropWithFallback(
  client: { call<T>(method: string, params?: unknown): Promise<T> },
  params: DropPushParams,
): Promise<DropPushDispatchResult> {
  try {
    const result = await client.call<DropPushResult>(Methods.DROP_PUSH, params);
    return {
      result,
      item: result.drop ?? result.clip,
      usedLegacyClipPush: false,
    };
  } catch (error) {
    if (!isDropPushUnsupportedError(error)) throw error;
    const legacyResult = await client.call<ClipPushResult>(Methods.CLIP_PUSH, params);
    return {
      result: legacyResult,
      item: legacyResult.drop ?? legacyResult.clip,
      usedLegacyClipPush: true,
    };
  }
}

export function dropCliViewerUrl(
  gatewayWsUrl: string,
  item: Pick<DropItem, 'id' | 'slug'>,
  usedLegacyClipPush: boolean,
): string {
  const base = gatewayHttpBaseFromWsUrl(gatewayWsUrl);
  const viewerPath = usedLegacyClipPush
    ? `/clips/${encodeURIComponent(item.slug ?? item.id)}`
    : dropViewerPath(item);
  return `${base}${viewerPath}`;
}

export function dropCliLinks(
  gateway: string,
  item: Pick<DropItem, 'id' | 'slug'>,
  legacy: boolean,
) {
  return {
    url: dropCliViewerUrl(gateway, item, legacy),
    viewUrl: 'farmslot://view/' + dropViewHash(item.slug ?? item.id),
  };
}

export function registerDropCommand(program: Command): void {
  program
    .command('drop')
    .alias('clip')
    .description(
      'Share live HTML boards, markdown, links, or copy-ready snippets to Farmslot Drops',
    )
    .option('--text <text>', 'Text to drop (default: read stdin)')
    .option('--link <url>', 'Drop one URL; clients show it as a tappable link')
    .option(
      '--file <path>',
      'Drop a sandboxed artifact file (.html, .htm, .svg, .md, .png, .jpg, .webp; max 5 MiB)',
    )
    .option('--label <label>', 'Short label shown above the drop')
    .option('--slug <slug>', 'Stable lowercase slug to update a canonical drop in place')
    .option('--tag <tag>', 'Repeatable tag for filtering (up to 8)', collectTag, [])
    .option('--source <source>', 'Source lane or session attribution')
    .option('--source-kind <kind>', 'Source kind: tmux, copilot, worker, or cli')
    .action(async (options: DropOptions, command: Command) => {
      const { client, output, target } = resolveContext(command);
      const emit = createEmitter(output, command);
      try {
        const stdinText =
          options.file === undefined &&
          options.text === undefined &&
          options.link === undefined &&
          !process.stdin.isTTY
            ? await readDropStdin(process.stdin)
            : undefined;
        const attribution = resolveDropAttribution(options);
        const params = withNativeSessionClaim(dropPushParams(options, stdinText, attribution));
        const { result, item, usedLegacyClipPush } = await pushDropWithFallback(client, params);
        const links =
          item.kind === 'artifact' ? dropCliLinks(target.url, item, usedLegacyClipPush) : undefined;
        if (emit.machine) {
          emit.ok(links ? { ...result, ...links } : result);
        } else if (links && item.artifact) {
          const title = item.label ?? item.artifact.fileName ?? 'artifact';
          output.write(
            `Dropped artifact "${title}" (${item.artifact.byteLength} bytes)\n${links.viewUrl}\n${links.url}\n`,
          );
        } else {
          output.write(
            `Dropped ${item.label ? `"${item.label}" ` : ''}(${Buffer.byteLength(item.text, 'utf8')} bytes)\n`,
          );
        }
      } catch (error) {
        emit.fail(error);
      }
    });
}
export const registerClipCommand = registerDropCommand;
