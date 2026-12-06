import type {
  NativeSessionAdvertisedCommand,
  NativeSessionCommandSource,
} from '../rpc/native-session-commands.js';

import type { NativeDisplayMode } from './display-mode.js';

export type NativeSlashCommandId = 'quiet' | 'standard' | 'verbose' | 'visual' | 'compact';
export type NativeSlashCommandSource = 'farmslot' | NativeSessionCommandSource;

export interface NativeSlashCommandSpec {
  id: string;
  command: `/${string}`;
  usage: string;
  description: string;
  badge: string;
  source?: NativeSlashCommandSource;
  argumentHint?: string;
}

export interface NativeSlashCommandOptions {
  /** When true, `/compact [focus]` routes directly to the runner's native compaction command. */
  supportsNativeCompaction?: boolean;
}

export interface MergeSlashCommandCatalogOptions extends NativeSlashCommandOptions {
  /** Optional custom built-in command specs (defaults to `NATIVE_SLASH_COMMANDS`). */
  baseCommands?: readonly NativeSlashCommandSpec[];
}

const SLASH_TOKEN_RE = /^[a-zA-Z0-9_.:-]+$/;
const SLASH_QUERY_RE = /^\s*\/([a-zA-Z0-9_.:-]*)$/;
const SLASH_DISPATCH_RE = /^\/([a-zA-Z0-9_.:-]+)(?:\s+([\s\S]*))?$/;
const TOKEN_BOUNDARY_RE = /[:._-]/;
export const DEFAULT_SLASH_MATCH_LIMIT = 50;

const defaultCatalogCache = new WeakMap<
  readonly NativeSessionAdvertisedCommand[],
  { native?: NativeSlashCommandSpec[]; prompt?: NativeSlashCommandSpec[] }
>();

export const NATIVE_SLASH_COMMANDS: readonly NativeSlashCommandSpec[] = [
  {
    id: 'quiet',
    command: '/quiet',
    usage: '/quiet',
    description: 'Collapse thinking and tool calls into a single turn pill',
    badge: 'Display',
    source: 'farmslot',
  },
  {
    id: 'standard',
    command: '/standard',
    usage: '/standard',
    description: 'Balanced view with collapsible thinking and grouped tools',
    badge: 'Display',
    source: 'farmslot',
  },
  {
    id: 'verbose',
    command: '/verbose',
    usage: '/verbose',
    description: 'Expand thinking blocks and tool details by default',
    badge: 'Display',
    source: 'farmslot',
  },
  {
    id: 'visual',
    command: '/visual',
    usage: '/visual <prompt>',
    description: 'Ask for a rich visual explanation, diagram, or interactive card',
    badge: 'Prompt',
    source: 'farmslot',
  },
  {
    id: 'compact',
    command: '/compact',
    usage: '/compact [focus]',
    description: 'Ask the agent to summarize and compact conversation context',
    badge: 'Context',
    source: 'farmslot',
  },
];

const NATIVE_COMPACT_DESCRIPTION = 'Compact conversation context natively in this runner';

const VISUAL_PROMPT_PREFIX =
  'Explain visually using a clear diagram, structured visual layout, or interactive card where helpful:';

const DEFAULT_COMPACT_PROMPT =
  'Summarize our conversation so far into a compact handoff: key decisions, current state, modified files, and remaining next steps.';

export function buildVisualSlashPrompt(args: string): string {
  const cleaned = args.trim();
  return cleaned ? `${VISUAL_PROMPT_PREFIX}\n\n${cleaned}` : `${VISUAL_PROMPT_PREFIX} `;
}

export function buildCompactSlashPrompt(
  focus: string,
  options?: NativeSlashCommandOptions,
): string {
  const cleaned = focus.trim();
  if (options?.supportsNativeCompaction) {
    return cleaned ? `/compact ${cleaned}` : '/compact';
  }
  if (!cleaned) return DEFAULT_COMPACT_PROMPT;
  return `${DEFAULT_COMPACT_PROMPT}\n\nFocus especially on: ${cleaned}`;
}

function normalizeAdvertisedName(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/^\/+/, '');
  if (!trimmed || !SLASH_TOKEN_RE.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Merge built-in Farmslot slash commands with runner-advertised commands and installed skills.
 * Built-in commands stay first and take precedence over duplicates; dynamic entries are sorted
 * alphabetically by command name.
 */
export function mergeSlashCommandCatalog(
  advertised?: readonly NativeSessionAdvertisedCommand[],
  options?: MergeSlashCommandCatalogOptions,
): NativeSlashCommandSpec[] {
  const supportsNativeCompaction = Boolean(options?.supportsNativeCompaction);
  const useCache = !options?.baseCommands && Boolean(advertised?.length);
  if (useCache && advertised) {
    const cached = defaultCatalogCache.get(advertised);
    const hit = supportsNativeCompaction ? cached?.native : cached?.prompt;
    if (hit) return hit;
  }
  const baseSource = options?.baseCommands ?? NATIVE_SLASH_COMMANDS;
  const builtIns = baseSource.map((spec) =>
    spec.id === 'compact' && supportsNativeCompaction
      ? { ...spec, description: NATIVE_COMPACT_DESCRIPTION }
      : spec,
  );
  if (!advertised?.length) return builtIns;

  const seen = new Set(builtIns.map((spec) => spec.command.slice(1).toLowerCase()));
  const dynamic: NativeSlashCommandSpec[] = [];
  for (const item of advertised) {
    const name = normalizeAdvertisedName(item.name);
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const argumentHint = item.argumentHint?.trim() || undefined;
    const description =
      item.description?.trim() ||
      (item.source === 'skill' ? 'Invoke installed skill' : 'Run native slash command');
    dynamic.push({
      id: name,
      command: `/${name}`,
      usage: argumentHint ? `/${name} ${argumentHint}` : `/${name}`,
      description,
      badge: item.source === 'skill' ? 'Skill' : 'Runner',
      source: item.source,
      ...(argumentHint ? { argumentHint } : {}),
    });
  }
  dynamic.sort((a, b) => a.id.toLowerCase().localeCompare(b.id.toLowerCase()));
  const merged = [...builtIns, ...dynamic];
  if (useCache) {
    const entry = defaultCatalogCache.get(advertised) ?? {};
    if (supportsNativeCompaction) entry.native = merged;
    else entry.prompt = merged;
    defaultCatalogCache.set(advertised, entry);
  }
  return merged;
}

/** True when `draft` begins with a `/command` token present in `catalog` (so context prefixes must not precede it). */
export function isKnownSlashCommandDraft(
  draft: string,
  catalog: readonly NativeSlashCommandSpec[],
): boolean {
  const match = SLASH_DISPATCH_RE.exec(draft.trim());
  if (!match) return false;
  const name = match[1]!.toLowerCase();
  return catalog.some((spec) => spec.command.slice(1).toLowerCase() === name);
}

function slashMatchRank(spec: NativeSlashCommandSpec, query: string): number {
  const name = spec.command.slice(1).toLowerCase();
  const id = spec.id.toLowerCase();
  if (name.startsWith(query) || id.startsWith(query)) return 0;
  const tokens = name.split(TOKEN_BOUNDARY_RE);
  if (tokens.some((token) => token.startsWith(query))) return 1;
  if (name.includes(query) || id.includes(query)) return 2;
  return -1;
}

/**
 * Return matching slash commands while the user is typing a command token at the start
 * of the composer (before entering arguments or a newline). Prefix matches rank first,
 * followed by token-segment matches and substring matches.
 */
export function matchSlashCommandQuery(
  draft: string,
  commands: readonly NativeSlashCommandSpec[] = NATIVE_SLASH_COMMANDS,
  limit = DEFAULT_SLASH_MATCH_LIMIT,
): NativeSlashCommandSpec[] {
  const match = SLASH_QUERY_RE.exec(draft);
  if (!match) return [];
  const query = match[1]!.toLowerCase();
  if (!query) return commands.slice(0, limit);
  const ranked: Array<{ spec: NativeSlashCommandSpec; rank: number; order: number }> = [];
  for (let index = 0; index < commands.length; index++) {
    const spec = commands[index]!;
    const rank = slashMatchRank(spec, query);
    if (rank >= 0) ranked.push({ spec, rank, order: index });
  }
  ranked.sort((a, b) => a.rank - b.rank || a.order - b.order);
  return ranked.slice(0, limit).map((entry) => entry.spec);
}

export type NativeSlashCommandAction =
  | { kind: 'set-display-mode'; mode: NativeDisplayMode; notice: string }
  | { kind: 'send-prompt'; command: 'visual' | 'compact'; prompt: string; native?: boolean }
  | { kind: 'update-draft'; draft: string; notice?: string }
  | { kind: 'passthrough' };

/**
 * Dispatch a submitted composer draft when it invokes one of the built-in Farmslot slash commands.
 * Skills, runner-native slash commands, and filesystem paths pass through verbatim.
 */
export function dispatchSlashCommand(
  draft: string,
  options?: NativeSlashCommandOptions,
): NativeSlashCommandAction {
  const trimmed = draft.trim();
  const match = SLASH_DISPATCH_RE.exec(trimmed);
  if (!match) return { kind: 'passthrough' };
  const name = match[1]!.toLowerCase();
  const args = (match[2] ?? '').trim();

  switch (name) {
    case 'quiet':
      if (args) return { kind: 'passthrough' };
      return {
        kind: 'set-display-mode',
        mode: 'quiet',
        notice: 'Switched to Quiet mode.',
      };
    case 'standard':
      if (args) return { kind: 'passthrough' };
      return {
        kind: 'set-display-mode',
        mode: 'standard',
        notice: 'Switched to Standard mode.',
      };
    case 'verbose':
      if (args) return { kind: 'passthrough' };
      return {
        kind: 'set-display-mode',
        mode: 'verbose',
        notice: 'Switched to Verbose mode.',
      };
    case 'visual':
      if (!args) {
        return {
          kind: 'update-draft',
          draft: '/visual ',
          notice: 'Add a topic after /visual to request a visual explanation.',
        };
      }
      return {
        kind: 'send-prompt',
        command: 'visual',
        prompt: buildVisualSlashPrompt(args),
      };
    case 'compact':
      return {
        kind: 'send-prompt',
        command: 'compact',
        prompt: buildCompactSlashPrompt(args, options),
        ...(options?.supportsNativeCompaction ? { native: true } : {}),
      };
    default:
      return { kind: 'passthrough' };
  }
}

/**
 * Action taken when the user picks a slash command item from the composer menu/bar.
 */
export function selectSlashCommandItem(
  spec: NativeSlashCommandSpec,
  options?: NativeSlashCommandOptions,
): NativeSlashCommandAction {
  if (spec.source !== 'skill' && spec.source !== 'runner') {
    switch (spec.id) {
      case 'quiet':
      case 'standard':
      case 'verbose':
        return dispatchSlashCommand(spec.command);
      case 'visual':
        return {
          kind: 'update-draft',
          draft: '/visual ',
          notice: 'Type your prompt after /visual and send.',
        };
      case 'compact':
        if (options?.supportsNativeCompaction) {
          return {
            kind: 'update-draft',
            draft: '/compact ',
            notice: 'Press send to compact context natively, or add a focus topic.',
          };
        }
        return {
          kind: 'update-draft',
          draft: buildCompactSlashPrompt(''),
          notice: 'Inserted compact summary prompt. Edit or send.',
        };
    }
  }
  const hint = spec.argumentHint ? ` (${spec.argumentHint})` : '';
  return {
    kind: 'update-draft',
    draft: `${spec.command} `,
    notice: `Inserted ${spec.command}${hint}. Add arguments or send.`,
  };
}
