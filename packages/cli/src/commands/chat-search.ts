import type { Command } from 'commander';

import {
  Methods,
  NATIVE_SESSION_SEARCH_LIMIT,
  type NativeSessionSearchParams,
  type NativeSessionSearchResult,
} from '@farmslot/protocol';

import { dim } from '../colors.js';
import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';

/** `--limit` must be a whole number; the gateway checks its range and the query grammar. */
function parseLimit(raw: string): number {
  if (/^\d+$/.test(raw.trim())) return Number(raw);
  throw Object.assign(new Error(`--limit must be a whole number, got "${raw}"`), {
    code: 'INVALID_PARAMS',
    userAction: `Pass --limit 1 to ${NATIVE_SESSION_SEARCH_LIMIT.max}.`,
  });
}

/** Query words are joined, so qualifiers need no shell quoting: `search repo:o/r pr:12 flaky`. */
export function chatSearchParams(
  words: readonly string[],
  options: { limit?: string; node?: string },
): NativeSessionSearchParams {
  return {
    query: words.join(' ').trim(),
    ...(options.limit !== undefined ? { limit: parseLimit(options.limit) } : {}),
    ...(options.node ? { executionNodeId: options.node } : {}),
  };
}

export function renderChatSearch(result: NativeSessionSearchResult): string {
  if (!result.hits.length) return dim(`No sessions matched (${result.elapsedMs} ms)`);
  const lines = result.hits.map((hit) => {
    const where = [hit.repo, hit.branch].filter(Boolean).join(' ');
    const state = hit.state ? ` [${hit.state}]` : '';
    return [
      `${hit.sessionId.slice(0, 8)}${state} ${hit.title ?? hit.laneLabel ?? '(untitled)'}`,
      where ? `  ${where}` : '',
      `  ${dim(`${hit.executionNodeId} | ${hit.matchReasons.join(', ')}`)}`,
    ].join('');
  });
  const more = result.truncated ? ', more matched: raise --limit or narrow the query' : '';
  return [...lines, dim(`${result.hits.length} hit(s) in ${result.elapsedMs} ms${more}`)].join(
    '\n',
  );
}

export function registerChatSearch(chat: Command): void {
  chat
    .command('search <query...>')
    .description(
      'Search sessions by title, lane, branch and link text, or repo:, pr:, ticket:, branch:, run:, artifact:, parent:, prompt:, state:active|closed',
    )
    .option('--limit <n>', `Maximum hits, 1 to ${NATIVE_SESSION_SEARCH_LIMIT.max}`)
    .action(async (words: string[], opts: { limit?: string }, cmd: Command) => {
      const { client, output } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      try {
        const node = cmd.optsWithGlobals().node;
        const params = chatSearchParams(words, {
          ...opts,
          ...(typeof node === 'string' && node.trim() ? { node: node.trim() } : {}),
        });
        const result = await client.call<NativeSessionSearchResult>(
          Methods.NATIVE_SESSION_SEARCH,
          params,
        );
        if (emit.machine) emit.ok(result);
        else output.write(`${renderChatSearch(result)}\n`);
      } catch (error) {
        emit.fail(error);
      }
    });
}
