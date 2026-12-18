import type { NativeSessionInfo } from '../rpc/native-session.js';
import {
  NATIVE_SKILL_ARGUMENT_HINT_MAX_CHARS,
  NATIVE_SKILL_DESCRIPTION_MAX_CHARS,
  type NativeSessionAdvertisedCommand,
  type NativeSessionSkillDescriptor,
  type NativeSkillSource,
} from '../rpc/native-session-commands.js';

const SKILL_SOURCES: ReadonlySet<string> = new Set<NativeSkillSource>([
  'workspace',
  'user',
  'bundled',
  'runner',
]);

const SKILL_SOURCE_LABELS: Readonly<Record<NativeSkillSource, string>> = {
  workspace: 'Workspace',
  user: 'User',
  bundled: 'Bundled',
  runner: 'Runner',
};

export function isNativeSkillSource(value: unknown): value is NativeSkillSource {
  return typeof value === 'string' && SKILL_SOURCES.has(value);
}

/** Collapse whitespace and truncate a skill description or hint to a bounded max length. */
export function normalizeSkillDescription(
  value: unknown,
  maxLength = NATIVE_SKILL_DESCRIPTION_MAX_CHARS,
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  if (maxLength <= 1) return collapsed.slice(0, Math.max(0, maxLength));
  return collapsed.length <= maxLength ? collapsed : `${collapsed.slice(0, maxLength - 1)}…`;
}

/** Human-readable scope badge label for a skill origin. */
export function skillSourceLabel(source: NativeSkillSource): string {
  return SKILL_SOURCE_LABELS[source];
}

/**
 * Bound advertised command descriptions and validate `skillSource` at transport/gateway boundaries.
 */
export function normalizeAdvertisedCommandsForSession(
  commands: readonly NativeSessionAdvertisedCommand[] | undefined,
): NativeSessionAdvertisedCommand[] | undefined {
  if (!commands?.length) return undefined;
  const normalized: NativeSessionAdvertisedCommand[] = [];
  for (const item of commands) {
    if (!item || typeof item.name !== 'string') continue;
    const name = item.name.trim().replace(/^\/+/, '');
    if (!name) continue;
    const description = normalizeSkillDescription(
      item.description,
      NATIVE_SKILL_DESCRIPTION_MAX_CHARS,
    );
    const argumentHint = normalizeSkillDescription(
      item.argumentHint,
      NATIVE_SKILL_ARGUMENT_HINT_MAX_CHARS,
    );
    const skillSource = isNativeSkillSource(item.skillSource) ? item.skillSource : undefined;
    normalized.push({
      name,
      source: item.source === 'skill' ? 'skill' : 'runner',
      ...(description ? { description } : {}),
      ...(argumentHint ? { argumentHint } : {}),
      ...(skillSource ? { skillSource } : {}),
    });
  }
  return normalized.length ? normalized : undefined;
}

/**
 * Bounded skill descriptors shared by Command Center and Companion chat browsers:
 * sorted alphabetically by name, deduplicated, with bounded descriptions and source scopes.
 */
export function nativeSessionSkills(
  session: Pick<NativeSessionInfo, 'availableCommands'> | null | undefined,
): NativeSessionSkillDescriptor[] {
  const byKey = new Map<string, NativeSessionSkillDescriptor>();
  for (const command of session?.availableCommands ?? []) {
    if (command.source !== 'skill') continue;
    const name = command.name.trim().replace(/^\/+/, '');
    if (!name) continue;
    const key = name.toLowerCase();
    const description = normalizeSkillDescription(
      command.description,
      NATIVE_SKILL_DESCRIPTION_MAX_CHARS,
    );
    const argumentHint = normalizeSkillDescription(
      command.argumentHint,
      NATIVE_SKILL_ARGUMENT_HINT_MAX_CHARS,
    );
    const source: NativeSkillSource = isNativeSkillSource(command.skillSource)
      ? command.skillSource
      : 'runner';
    const existing = byKey.get(key);
    if (existing) {
      if (!existing.description && description) existing.description = description;
      if (!existing.argumentHint && argumentHint) existing.argumentHint = argumentHint;
      if (existing.source === 'runner' && source !== 'runner') existing.source = source;
      continue;
    }
    byKey.set(key, {
      name,
      ...(description ? { description } : {}),
      ...(argumentHint ? { argumentHint } : {}),
      source,
    });
  }
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Backward-compatible projection of skill names only for existing `skills: string[]` callers.
 */
export function nativeSessionSkillNames(
  session: Pick<NativeSessionInfo, 'availableCommands'> | null | undefined,
): string[] {
  return nativeSessionSkills(session).map((skill) => skill.name);
}

/**
 * Accept either legacy `string[]` skill names or structured `NativeSessionSkillDescriptor[]`.
 */
export function normalizeSkillPickerInput(
  skills: readonly (string | NativeSessionSkillDescriptor)[],
): NativeSessionSkillDescriptor[] {
  const byKey = new Map<string, NativeSessionSkillDescriptor>();
  for (const item of skills) {
    if (typeof item === 'string') {
      const name = item.trim().replace(/^\/+/, '');
      if (!name) continue;
      const key = name.toLowerCase();
      if (!byKey.has(key)) byKey.set(key, { name, source: 'runner' });
      continue;
    }
    if (!item || typeof item.name !== 'string') continue;
    const name = item.name.trim().replace(/^\/+/, '');
    if (!name) continue;
    const key = name.toLowerCase();
    const description = normalizeSkillDescription(
      item.description,
      NATIVE_SKILL_DESCRIPTION_MAX_CHARS,
    );
    const argumentHint = normalizeSkillDescription(
      item.argumentHint,
      NATIVE_SKILL_ARGUMENT_HINT_MAX_CHARS,
    );
    const source: NativeSkillSource = isNativeSkillSource(item.source) ? item.source : 'runner';
    const existing = byKey.get(key);
    if (existing) {
      if (!existing.description && description) existing.description = description;
      if (!existing.argumentHint && argumentHint) existing.argumentHint = argumentHint;
      if (existing.source === 'runner' && source !== 'runner') existing.source = source;
      continue;
    }
    byKey.set(key, {
      name,
      ...(description ? { description } : {}),
      ...(argumentHint ? { argumentHint } : {}),
      source,
    });
  }
  return [...byKey.values()];
}

/**
 * Filter skills across name and description text (case-insensitive).
 * Name prefix matches rank first, then name substring matches, then description matches.
 */
export function filterNativeSessionSkills(
  skills: readonly NativeSessionSkillDescriptor[],
  query: string,
  sourceFilter?: NativeSkillSource | 'all',
): NativeSessionSkillDescriptor[] {
  const scoped =
    sourceFilter && sourceFilter !== 'all'
      ? skills.filter((skill) => skill.source === sourceFilter)
      : [...skills];
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return scoped;
  const terms = normalizedQuery.split(/\s+/).filter(Boolean);
  const ranked: Array<{ skill: NativeSessionSkillDescriptor; rank: number; order: number }> = [];
  for (let order = 0; order < scoped.length; order++) {
    const skill = scoped[order]!;
    const nameLower = skill.name.toLowerCase();
    const descLower = (skill.description ?? '').toLowerCase();
    const combined = `${nameLower} ${descLower}`;
    if (!terms.every((term) => combined.includes(term))) continue;
    const rank = nameLower.startsWith(normalizedQuery)
      ? 0
      : nameLower.includes(normalizedQuery)
        ? 1
        : terms.every((term) => nameLower.includes(term))
          ? 2
          : 3;
    ranked.push({ skill, rank, order });
  }
  ranked.sort((a, b) => a.rank - b.rank || a.order - b.order);
  return ranked.map((entry) => entry.skill);
}

function skillTokens(names: readonly string[]): string[] {
  return names.map((name) => `/${name.trim().replace(/^\/+/, '')}`);
}

/** Explicit skill invocation prompt for direct execution (`/<name>` or `/<name> <args>`). */
export function skillRunPrompt(name: string, args?: string): string {
  const cleanName = name.trim().replace(/^\/+/, '');
  const cleanArgs = args?.trim() ?? '';
  return cleanArgs ? `/${cleanName} ${cleanArgs}` : `/${cleanName}`;
}

function hasCompleteInvocation(trimmedDraft: string, token: string): boolean {
  if (trimmedDraft === token) return true;
  if (trimmedDraft.startsWith(`${token} `) || trimmedDraft.startsWith(`${token}\n`)) return true;
  return trimmedDraft.split('\n').some((line) => line.trim() === token);
}

/** Composer draft with `/skill` tokens in front; tokens already in the draft are not repeated. */
export function draftWithSkillTokens(draft: string, names: readonly string[]): string {
  const words = new Set(draft.split(/\s+/).filter(Boolean));
  const trimmedDraft = draft.trim();
  const missing = skillTokens(names).filter((token) =>
    /\s/.test(token) ? !hasCompleteInvocation(trimmedDraft, token) : !words.has(token),
  );
  if (!missing.length) return draft;
  return trimmedDraft ? `${missing.join(' ')} ${trimmedDraft}` : `${missing.join(' ')} `;
}

/** The single message that attaches skills for the rest of the session. */
export function skillsForSessionMessage(names: readonly string[]): string {
  return `Load and follow these skills for the rest of this session: ${skillTokens(names).join(' ')}`;
}
