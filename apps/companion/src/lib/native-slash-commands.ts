import type { NativeSessionInfo } from '@farmslot/protocol';
import {
  buildCompactSlashPrompt as buildCompactSlashPromptShared,
  dispatchSlashCommand as dispatchSlashCommandShared,
  isKnownSlashCommandDraft,
  matchSlashCommandQuery as matchSlashCommandQueryShared,
  mergeSlashCommandCatalog,
  type NativeSlashCommandAction,
  type NativeSlashCommandOptions,
  type NativeSlashCommandSpec,
  selectSlashCommandItem as selectSlashCommandItemShared,
} from '@farmslot/protocol/native-session-models/slash-commands';

export {
  buildCompactSlashPrompt,
  buildVisualSlashPrompt,
  DEFAULT_SLASH_MATCH_LIMIT,
  dispatchSlashCommand,
  isKnownSlashCommandDraft,
  mergeSlashCommandCatalog,
  type MergeSlashCommandCatalogOptions,
  type NativeSlashCommandAction,
  type NativeSlashCommandId,
  type NativeSlashCommandOptions,
  type NativeSlashCommandSource,
  type NativeSlashCommandSpec,
  selectSlashCommandItem,
} from '@farmslot/protocol/native-session-models/slash-commands';

export const NATIVE_SLASH_COMMANDS: readonly NativeSlashCommandSpec[] = [
  {
    id: 'quiet',
    command: '/quiet',
    usage: '/quiet',
    description: 'Collapse thinking & tools into one pill',
    badge: 'Display',
    source: 'farmslot',
  },
  {
    id: 'standard',
    command: '/standard',
    usage: '/standard',
    description: 'Balanced view with grouped tools',
    badge: 'Display',
    source: 'farmslot',
  },
  {
    id: 'verbose',
    command: '/verbose',
    usage: '/verbose',
    description: 'Expand thinking & tool steps by default',
    badge: 'Display',
    source: 'farmslot',
  },
  {
    id: 'visual',
    command: '/visual',
    usage: '/visual <prompt>',
    description: 'Ask for a visual diagram or card',
    badge: 'Prompt',
    source: 'farmslot',
  },
  {
    id: 'compact',
    command: '/compact',
    usage: '/compact [focus]',
    description: 'Summarize & compact conversation context',
    badge: 'Context',
    source: 'farmslot',
  },
];

export function matchSlashCommandQuery(
  draft: string,
  commands: readonly NativeSlashCommandSpec[] = NATIVE_SLASH_COMMANDS,
): NativeSlashCommandSpec[] {
  return matchSlashCommandQueryShared(draft, commands);
}

export function companionSlashOptionsForSession(
  session: Pick<NativeSessionInfo, 'capabilities'> | undefined,
): NativeSlashCommandOptions {
  return { supportsNativeCompaction: Boolean(session?.capabilities.contextCompaction) };
}

export function matchSessionSlashCommands(
  draft: string,
  session: Pick<NativeSessionInfo, 'availableCommands' | 'capabilities'> | undefined,
): NativeSlashCommandSpec[] {
  const catalog = mergeSlashCommandCatalog(session?.availableCommands, {
    ...companionSlashOptionsForSession(session),
    baseCommands: NATIVE_SLASH_COMMANDS,
  });
  return matchSlashCommandQueryShared(draft, catalog);
}

export function selectSessionSlashCommand(
  spec: NativeSlashCommandSpec,
  session: Pick<NativeSessionInfo, 'capabilities'> | undefined,
): NativeSlashCommandAction {
  return selectSlashCommandItemShared(spec, companionSlashOptionsForSession(session));
}

export function dispatchSessionSlashCommand(
  draft: string,
  session: Pick<NativeSessionInfo, 'capabilities'> | undefined,
): NativeSlashCommandAction {
  return dispatchSlashCommandShared(draft, companionSlashOptionsForSession(session));
}

export function isLocalSessionSlashReady(
  draft: string,
  session: Pick<NativeSessionInfo, 'capabilities'> | undefined,
): boolean {
  return (
    Boolean(draft.trim()) && dispatchSessionSlashCommand(draft, session).kind === 'set-display-mode'
  );
}

export function buildSessionCompactPrompt(
  session: Pick<NativeSessionInfo, 'capabilities'> | undefined,
  focus = '',
): string {
  return buildCompactSlashPromptShared(focus, companionSlashOptionsForSession(session));
}

export function isKnownSessionSlashDraft(
  draft: string,
  session: Pick<NativeSessionInfo, 'availableCommands' | 'capabilities'> | undefined,
): boolean {
  const catalog = mergeSlashCommandCatalog(session?.availableCommands, {
    ...companionSlashOptionsForSession(session),
    baseCommands: NATIVE_SLASH_COMMANDS,
  });
  return isKnownSlashCommandDraft(draft, catalog);
}

/** Resolve a submitted Companion composer draft, preserving leading `/` for known skills/commands. */
export function resolveCompanionSlashSend(
  draft: string,
  session: Pick<NativeSessionInfo, 'availableCommands' | 'capabilities'> | undefined,
): NativeSlashCommandAction | { kind: 'send-raw'; text: string } {
  const trimmed = draft.trim();
  if (!trimmed) return { kind: 'passthrough' };
  const slash = dispatchSessionSlashCommand(draft, session);
  if (slash.kind !== 'passthrough') return slash;
  return isKnownSessionSlashDraft(draft, session)
    ? { kind: 'send-raw', text: trimmed }
    : { kind: 'passthrough' };
}
