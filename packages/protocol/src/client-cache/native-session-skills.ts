import type { NativeSessionInfo } from '../rpc/native-session.js';

/**
 * Ad-hoc skill loading shared by Command Center and Companion chat: the skills a session
 * advertises, the `/skill` tokens for one turn, and the one message that keeps them loaded.
 */
export function nativeSessionSkillNames(
  session: Pick<NativeSessionInfo, 'availableCommands'> | null | undefined,
): string[] {
  const names = new Set<string>();
  for (const command of session?.availableCommands ?? []) {
    const name = command.source === 'skill' ? command.name.trim() : '';
    if (name) names.add(name);
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

function skillTokens(names: readonly string[]): string[] {
  return names.map((name) => `/${name}`);
}

/** Composer draft with `/skill` tokens in front; tokens already in the draft are not repeated. */
export function draftWithSkillTokens(draft: string, names: readonly string[]): string {
  const words = new Set(draft.split(/\s+/).filter(Boolean));
  const missing = skillTokens(names).filter((token) => !words.has(token));
  if (!missing.length) return draft;
  const body = draft.trim();
  return body ? `${missing.join(' ')} ${body}` : `${missing.join(' ')} `;
}

/** The single message that attaches skills for the rest of the session. */
export function skillsForSessionMessage(names: readonly string[]): string {
  return `Load and follow these skills for the rest of this session: ${skillTokens(names).join(' ')}`;
}
