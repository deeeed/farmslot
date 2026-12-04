// clip.ts — `farmslot clip`: push copy-ready text, links, or sandboxed artifacts to Farmslot Clipboard.
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import type { Command } from 'commander';

import {
  CLIP_ARTIFACT_MAX_BYTES,
  CLIP_TAGS_MAX_COUNT,
  CLIP_TEXT_MAX_BYTES,
  clipArtifactContentTypeForFileName,
  clipLinkUrl,
  type ClipPushParams,
  type ClipPushResult,
  type ClipSourceKind,
  clipViewerPath,
  isClipSourceKind,
  isValidClipSlug,
  isValidClipTag,
  Methods,
} from '@farmslot/protocol';

import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';

export interface ClipOptions {
  text?: string;
  link?: string;
  file?: string;
  label?: string;
  slug?: string;
  tag?: string[];
  source?: string;
  sourceKind?: string;
}

export interface ResolvedClipAttribution {
  source?: string;
  sourceKind?: ClipSourceKind;
}

function clipError(message: string, userAction: string): Error {
  return Object.assign(new Error(message), { code: 'INVALID_CLIP', userAction });
}

/** Reads stdin up to one byte past the cap, so an oversized pipe fails without buffering it all. */
export async function readClipStdin(stdin: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stdin) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    chunks.push(buffer);
    bytes += buffer.byteLength;
    if (bytes > CLIP_TEXT_MAX_BYTES) break;
  }
  return Buffer.concat(chunks).toString('utf8');
}

function readClipArtifactFile(filePath: string): {
  contentBase64: string;
  contentType: string;
  fileName: string;
} {
  const resolved = path.resolve(filePath);
  const fileName = path.basename(resolved);
  const contentType = clipArtifactContentTypeForFileName(fileName);
  if (!contentType) {
    throw clipError(
      `Unsupported artifact file extension: ${fileName}`,
      'Supported extensions: .html, .htm, .svg, .md, .png, .jpg, .jpeg, .webp.',
    );
  }
  let stat;
  try {
    stat = statSync(resolved);
  } catch (err) {
    throw clipError(
      `Cannot read file "${filePath}": ${(err as Error).message}`,
      'Check that the file exists and is readable.',
    );
  }
  if (!stat.isFile()) {
    throw clipError(`Not a regular file: ${filePath}`, 'Pass a regular file path to --file.');
  }
  if (stat.size === 0) {
    throw clipError(
      `Artifact file is empty: ${filePath}`,
      'Write content to the file before clipping.',
    );
  }
  if (stat.size > CLIP_ARTIFACT_MAX_BYTES) {
    throw clipError(
      `Artifact file is ${stat.size} bytes; the limit is ${CLIP_ARTIFACT_MAX_BYTES} bytes`,
      'Reduce the file size below 5 MiB or link to it instead.',
    );
  }
  const bytes = readFileSync(resolved);
  if (bytes.byteLength > CLIP_ARTIFACT_MAX_BYTES) {
    throw clipError(
      `Artifact file is ${bytes.byteLength} bytes; the limit is ${CLIP_ARTIFACT_MAX_BYTES} bytes`,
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
    if (!isValidClipTag(tag)) {
      throw clipError(
        `Invalid tag "${raw}"`,
        'Use short lowercase slugs matching [a-z0-9][a-z0-9._-]{0,31}.',
      );
    }
    if (!seen.has(tag)) {
      seen.add(tag);
      deduped.push(tag);
    }
  }
  if (deduped.length > CLIP_TAGS_MAX_COUNT) {
    throw clipError(
      `Too many tags (${deduped.length}); maximum is ${CLIP_TAGS_MAX_COUNT}`,
      `Pass at most ${CLIP_TAGS_MAX_COUNT} --tag values.`,
    );
  }
  return deduped.length > 0 ? deduped : undefined;
}

function normalizeSlug(rawSlug: string | undefined): string | undefined {
  if (rawSlug === undefined) return undefined;
  const slug = rawSlug.trim();
  if (!slug) return undefined;
  if (!isValidClipSlug(slug)) {
    throw clipError(
      `Invalid slug "${rawSlug}"`,
      'Use lowercase letters, digits, and hyphens: [a-z0-9][a-z0-9-]{0,63}.',
    );
  }
  return slug;
}

/**
 * Resolve clip source and sourceKind attribution:
 * explicit CLI flags win -> FARMSLOT_SESSION_LABEL / FARMSLOT_RUN_ID -> tmux session -> 'cli'.
 */
export function resolveClipAttribution(
  options: Pick<ClipOptions, 'source' | 'sourceKind'>,
  env: NodeJS.ProcessEnv = process.env,
  detectTmuxSession: () => string | undefined = tmuxSession,
): ResolvedClipAttribution {
  const explicitSource = options.source?.trim() || undefined;
  let explicitKind: ClipSourceKind | undefined;
  if (options.sourceKind !== undefined) {
    const trimmed = options.sourceKind.trim();
    if (!isClipSourceKind(trimmed)) {
      throw clipError(
        `Invalid --source-kind "${options.sourceKind}"`,
        'Use one of: tmux, copilot, worker, cli.',
      );
    }
    explicitKind = trimmed;
  }

  let detectedSource: string | undefined;
  let detectedKind: ClipSourceKind | undefined;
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

/** Convert a gateway WebSocket URL (`ws://...` or `wss://...`) into its HTTP(S) origin base. */
export function gatewayHttpBaseFromWsUrl(wsUrl: string): string {
  const trimmed = wsUrl.trim();
  const httpUrl = trimmed.replace(/^ws:\/\//i, 'http://').replace(/^wss:\/\//i, 'https://');
  return httpUrl.replace(/\/ws\/?$/i, '').replace(/\/+$/u, '');
}

export function clipPushParams(
  options: ClipOptions,
  stdinText: string | undefined,
  attribution?: string | ResolvedClipAttribution,
): ClipPushParams {
  const resolvedAttribution: ResolvedClipAttribution =
    typeof attribution === 'string' ? { source: attribution } : (attribution ?? {});
  const source = options.source?.trim() || resolvedAttribution.source;
  const sourceKind =
    options.sourceKind !== undefined
      ? (() => {
          const trimmed = options.sourceKind.trim();
          if (!isClipSourceKind(trimmed)) {
            throw clipError(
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
      throw clipError('--file cannot be combined with --link', 'Pass either --file or --link.');
    }
    const artifact = readClipArtifactFile(options.file);
    const caption = options.text?.trim() || options.label?.trim() || artifact.fileName;
    if (Buffer.byteLength(caption, 'utf8') > CLIP_TEXT_MAX_BYTES) {
      throw clipError(
        `Clip caption is over the ${CLIP_TEXT_MAX_BYTES}-byte limit`,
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
    throw clipError('--link takes no other text', 'Pass either --link <url> or --text/stdin.');
  const kind = options.link !== undefined ? 'link' : 'text';
  const text = options.link ?? options.text ?? stdinText;
  if (text === undefined || !text.trim())
    throw clipError(
      'Nothing to clip',
      'Pass --file <path>, --text "...", --link <url>, or pipe text on stdin.',
    );
  if (kind === 'link' && !clipLinkUrl(text))
    throw clipError(
      `Not an http(s) or Farmslot URL: ${text}`,
      'Pass one full http(s) or Farmslot URL to --link.',
    );
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > CLIP_TEXT_MAX_BYTES)
    throw clipError(
      `Clip text is over the ${CLIP_TEXT_MAX_BYTES}-byte limit`,
      'Clip a shorter excerpt, or link to the full text.',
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
 * The tmux session this command runs in, so a clip says which lane sent it. The source is only
 * a label: when tmux cannot answer (no binary, a stale socket) the clip is sent without one.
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

export function registerClipCommand(program: Command): void {
  program
    .command('clip')
    .description('Send copy-ready text, a link, or a sandboxed artifact file to Farmslot Clipboard')
    .option('--text <text>', 'Text to clip (default: read stdin)')
    .option('--link <url>', 'Clip one URL; clients show it as a tappable link')
    .option(
      '--file <path>',
      'Clip a sandboxed artifact file (.html, .htm, .svg, .md, .png, .jpg, .webp; max 5 MiB)',
    )
    .option('--label <label>', 'Short label shown above the clip')
    .option('--slug <slug>', 'Stable lowercase slug to update a canonical clip in place')
    .option('--tag <tag>', 'Repeatable tag for filtering (up to 8)', collectTag, [])
    .option('--source <source>', 'Source lane or session attribution')
    .option('--source-kind <kind>', 'Source kind: tmux, copilot, worker, or cli')
    .action(async (options: ClipOptions, command: Command) => {
      const { client, output, target } = resolveContext(command);
      const emit = createEmitter(output, command);
      try {
        const stdinText =
          options.file === undefined &&
          options.text === undefined &&
          options.link === undefined &&
          !process.stdin.isTTY
            ? await readClipStdin(process.stdin)
            : undefined;
        const attribution = resolveClipAttribution(options);
        const params = clipPushParams(options, stdinText, attribution);
        const result = await client.call<ClipPushResult>(Methods.CLIP_PUSH, params);
        const viewerUrl =
          result.clip.kind === 'artifact'
            ? `${gatewayHttpBaseFromWsUrl(target.url)}${clipViewerPath(result.clip)}`
            : undefined;
        if (emit.machine) {
          emit.ok(viewerUrl ? { ...result, url: viewerUrl } : result);
        } else if (viewerUrl && result.clip.artifact) {
          const title = result.clip.label ?? result.clip.artifact.fileName ?? 'artifact';
          output.write(
            `Clipped artifact "${title}" (${result.clip.artifact.byteLength} bytes)\n${viewerUrl}\n`,
          );
        } else {
          output.write(
            `Clipped ${result.clip.label ? `"${result.clip.label}" ` : ''}(${Buffer.byteLength(result.clip.text, 'utf8')} bytes)\n`,
          );
        }
      } catch (error) {
        emit.fail(error);
      }
    });
}
