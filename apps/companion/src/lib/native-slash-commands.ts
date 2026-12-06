import {
  matchSlashCommandQuery as matchSlashCommandQueryShared,
  type NativeSlashCommandSpec,
} from '@farmslot/protocol/native-session-models/slash-commands';

export {
  buildCompactSlashPrompt,
  buildVisualSlashPrompt,
  dispatchSlashCommand,
  type NativeSlashCommandAction,
  type NativeSlashCommandId,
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
  },
  {
    id: 'standard',
    command: '/standard',
    usage: '/standard',
    description: 'Balanced view with grouped tools',
    badge: 'Display',
  },
  {
    id: 'verbose',
    command: '/verbose',
    usage: '/verbose',
    description: 'Expand thinking & tool steps by default',
    badge: 'Display',
  },
  {
    id: 'visual',
    command: '/visual',
    usage: '/visual <prompt>',
    description: 'Ask for a visual diagram or card',
    badge: 'Prompt',
  },
  {
    id: 'compact',
    command: '/compact',
    usage: '/compact [focus]',
    description: 'Summarize & compact conversation context',
    badge: 'Context',
  },
];

export function matchSlashCommandQuery(draft: string): NativeSlashCommandSpec[] {
  return matchSlashCommandQueryShared(draft, NATIVE_SLASH_COMMANDS);
}
