import type { NativeDisplayMode } from './display-mode.js';

export type NativeSlashCommandId = 'quiet' | 'standard' | 'verbose' | 'visual' | 'compact';

export interface NativeSlashCommandSpec {
  id: NativeSlashCommandId;
  command: `/${NativeSlashCommandId}`;
  usage: string;
  description: string;
  badge: string;
}

export const NATIVE_SLASH_COMMANDS: readonly NativeSlashCommandSpec[] = [
  {
    id: 'quiet',
    command: '/quiet',
    usage: '/quiet',
    description: 'Collapse thinking and tool calls into a single turn pill',
    badge: 'Display',
  },
  {
    id: 'standard',
    command: '/standard',
    usage: '/standard',
    description: 'Balanced view with collapsible thinking and grouped tools',
    badge: 'Display',
  },
  {
    id: 'verbose',
    command: '/verbose',
    usage: '/verbose',
    description: 'Expand thinking blocks and tool details by default',
    badge: 'Display',
  },
  {
    id: 'visual',
    command: '/visual',
    usage: '/visual <prompt>',
    description: 'Ask for a rich visual explanation, diagram, or interactive card',
    badge: 'Prompt',
  },
  {
    id: 'compact',
    command: '/compact',
    usage: '/compact [focus]',
    description: 'Ask the agent to summarize and compact conversation context',
    badge: 'Context',
  },
];

const VISUAL_PROMPT_PREFIX =
  'Explain visually using a clear diagram, structured visual layout, or interactive card where helpful:';

const DEFAULT_COMPACT_PROMPT =
  'Summarize our conversation so far into a compact handoff: key decisions, current state, modified files, and remaining next steps.';

export function buildVisualSlashPrompt(args: string): string {
  const cleaned = args.trim();
  return cleaned ? `${VISUAL_PROMPT_PREFIX}\n\n${cleaned}` : `${VISUAL_PROMPT_PREFIX} `;
}

export function buildCompactSlashPrompt(focus: string): string {
  const cleaned = focus.trim();
  if (!cleaned) return DEFAULT_COMPACT_PROMPT;
  return `${DEFAULT_COMPACT_PROMPT}\n\nFocus especially on: ${cleaned}`;
}

/**
 * Return matching slash commands while the user is typing a command token at the start
 * of the composer (before entering arguments or a newline).
 */
export function matchSlashCommandQuery(
  draft: string,
  commands: readonly NativeSlashCommandSpec[] = NATIVE_SLASH_COMMANDS,
): NativeSlashCommandSpec[] {
  const match = /^\s*\/([a-zA-Z-]*)$/.exec(draft);
  if (!match) return [];
  const query = match[1]!.toLowerCase();
  return commands.filter(
    (spec) => !query || spec.id.startsWith(query) || spec.command.slice(1).startsWith(query),
  );
}

export type NativeSlashCommandAction =
  | { kind: 'set-display-mode'; mode: NativeDisplayMode; notice: string }
  | { kind: 'send-prompt'; command: 'visual' | 'compact'; prompt: string }
  | { kind: 'update-draft'; draft: string; notice?: string }
  | { kind: 'passthrough' };

/**
 * Dispatch a submitted composer draft when it invokes one of the supported slash commands.
 * Unknown slash strings (such as filesystem paths) pass through untouched.
 */
export function dispatchSlashCommand(draft: string): NativeSlashCommandAction {
  const trimmed = draft.trim();
  const match = /^\/([a-zA-Z-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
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
        prompt: buildCompactSlashPrompt(args),
      };
    default:
      return { kind: 'passthrough' };
  }
}

/**
 * Action taken when the user picks a slash command item from the composer menu/bar.
 */
export function selectSlashCommandItem(spec: NativeSlashCommandSpec): NativeSlashCommandAction {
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
      return {
        kind: 'update-draft',
        draft: buildCompactSlashPrompt(''),
        notice: 'Inserted compact summary prompt. Edit or send.',
      };
  }
}
