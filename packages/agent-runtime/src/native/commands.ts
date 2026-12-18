import {
  isNativeSkillSource,
  NATIVE_SKILL_ARGUMENT_HINT_MAX_CHARS,
  NATIVE_SKILL_DESCRIPTION_MAX_CHARS,
  type NativeContextCompactionEvidence,
  type NativeSessionAdvertisedCommand,
  type NativeSessionCommandSource,
  type NativeSessionInfo,
  normalizeSkillDescription,
} from '@farmslot/protocol';

import { NativeRequestRefused } from './process.js';
import { MAX_ADVERTISED_COMMANDS, normalizeAdvertisedCommandName } from './skill-discovery.js';

export {
  appendSkillInstructions,
  bundledSkillInstructions,
  clearSkillDiscoveryCache,
  discoverAdapterSkills,
  type DiscoveredSkill,
  discoverWorkspaceSkillCommands,
  getSkillDiscoveryCacheStats,
  normalizeAdvertisedCommandName,
  type ParsedSkillFrontmatter,
  parseSkillFrontmatter,
  resolveBundledSkill,
  type SkillDiscoveryCacheStats,
} from './skill-discovery.js';

function isExpectedPiCommandsError(error: unknown): boolean {
  if (error instanceof NativeRequestRefused) return true;
  return error instanceof Error && /timed out|process closed/i.test(error.message);
}

/** Interactive-only Claude TUI commands that have no headless stream-json behavior. */
const CLAUDE_TUI_ONLY_COMMANDS = new Set([
  'clear',
  'config',
  'copy',
  'exit',
  'ide',
  'login',
  'logout',
  'model',
  'permissions',
  'quit',
  'resume',
  'statusline',
  'terminal-setup',
  'theme',
  'vim',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Merge advertised command lists in priority order, deduplicating case-insensitively while
 * enriching missing descriptions, argument hints, or skill origin scopes from later lists.
 */
export function mergeAdvertisedCommands(
  ...lists: ReadonlyArray<readonly NativeSessionAdvertisedCommand[] | undefined>
): NativeSessionAdvertisedCommand[] {
  const byKey = new Map<string, NativeSessionAdvertisedCommand>();
  const ordered: NativeSessionAdvertisedCommand[] = [];

  for (const list of lists) {
    if (!list?.length) continue;
    for (const raw of list) {
      const name = normalizeAdvertisedCommandName(raw.name);
      if (!name) continue;
      const description = normalizeSkillDescription(
        raw.description,
        NATIVE_SKILL_DESCRIPTION_MAX_CHARS,
      );
      const argumentHint = normalizeSkillDescription(
        raw.argumentHint,
        NATIVE_SKILL_ARGUMENT_HINT_MAX_CHARS,
      );
      const skillSource = isNativeSkillSource(raw.skillSource) ? raw.skillSource : undefined;
      const key = name.toLowerCase();
      const existing = byKey.get(key);
      if (existing) {
        if (existing.source !== 'skill' && raw.source === 'skill') existing.source = 'skill';
        if (!existing.description && description) existing.description = description;
        if (!existing.argumentHint && argumentHint) existing.argumentHint = argumentHint;
        if (!existing.skillSource && skillSource) existing.skillSource = skillSource;
        continue;
      }
      if (ordered.length >= MAX_ADVERTISED_COMMANDS) break;
      const entry: NativeSessionAdvertisedCommand = {
        name,
        source: raw.source,
        ...(description ? { description } : {}),
        ...(argumentHint ? { argumentHint } : {}),
        ...(skillSource ? { skillSource } : {}),
      };
      byKey.set(key, entry);
      ordered.push(entry);
    }
  }
  return ordered;
}

function parseCommandList(
  rawList: unknown,
  defaultSource: NativeSessionCommandSource,
  filterTuiOnly = false,
): NativeSessionAdvertisedCommand[] {
  if (!Array.isArray(rawList)) return [];
  const results: NativeSessionAdvertisedCommand[] = [];
  for (const item of rawList) {
    if (typeof item === 'string') {
      const name = normalizeAdvertisedCommandName(item);
      if (!name) continue;
      if (
        filterTuiOnly &&
        defaultSource !== 'skill' &&
        CLAUDE_TUI_ONLY_COMMANDS.has(name.toLowerCase())
      ) {
        continue;
      }
      results.push({ name, source: defaultSource });
      continue;
    }
    if (!isRecord(item)) continue;
    const name = normalizeAdvertisedCommandName(item.name);
    if (!name) continue;
    const source: NativeSessionCommandSource =
      item.source === 'skill' ||
      defaultSource === 'skill' ||
      name.toLowerCase().startsWith('skill:')
        ? 'skill'
        : 'runner';
    if (filterTuiOnly && source !== 'skill' && CLAUDE_TUI_ONLY_COMMANDS.has(name.toLowerCase())) {
      continue;
    }
    const input = isRecord(item.input) ? item.input : undefined;
    const description = normalizeSkillDescription(
      item.description,
      NATIVE_SKILL_DESCRIPTION_MAX_CHARS,
    );
    const argumentHint = normalizeSkillDescription(
      item.argumentHint ?? item.argument_hint ?? input?.hint,
      NATIVE_SKILL_ARGUMENT_HINT_MAX_CHARS,
    );
    const skillSource = isNativeSkillSource(item.skillSource) ? item.skillSource : undefined;
    results.push({
      name,
      source,
      ...(description ? { description } : {}),
      ...(argumentHint ? { argumentHint } : {}),
      ...(skillSource ? { skillSource } : {}),
    });
  }
  return results;
}

/** Extract advertised slash commands and skills from Claude `initialize` or `system:init` payloads. */
export function extractClaudeCommands(payload: unknown): NativeSessionAdvertisedCommand[] {
  if (!isRecord(payload)) return [];
  return mergeAdvertisedCommands(
    parseCommandList(payload.skills, 'skill', false),
    parseCommandList(payload.commands, 'runner', true),
    parseCommandList(payload.slash_commands, 'runner', true),
  );
}

/** Extract advertised commands and skills from Pi's `get_commands` RPC response payload. */
export function extractPiCommands(payload: unknown): NativeSessionAdvertisedCommand[] {
  if (!isRecord(payload)) return [];
  return mergeAdvertisedCommands(parseCommandList(payload.commands, 'runner', false));
}

/** Extract advertised commands from an ACP `available_commands_update` session update. */
export function extractAcpCommands(update: unknown): NativeSessionAdvertisedCommand[] {
  if (!isRecord(update)) return [];
  return mergeAdvertisedCommands(
    parseCommandList(update.availableCommands ?? update.available_commands, 'runner', false),
  );
}

function sameAdvertisedCommands(
  a: readonly NativeSessionAdvertisedCommand[] | undefined,
  b: readonly NativeSessionAdvertisedCommand[] | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const x = left[i]!;
    const y = right[i]!;
    if (
      x.name !== y.name ||
      x.source !== y.source ||
      x.description !== y.description ||
      x.argumentHint !== y.argumentHint ||
      x.skillSource !== y.skillSource
    ) {
      return false;
    }
  }
  return true;
}

/** Merge runner-reported commands with discovered workspace skills onto `info.availableCommands`. */
export function applySessionCommandsUpdate(
  info: NativeSessionInfo,
  discoveredSkills: readonly NativeSessionAdvertisedCommand[],
  runnerCommands?: readonly NativeSessionAdvertisedCommand[],
): boolean {
  const merged = mergeAdvertisedCommands(runnerCommands, discoveredSkills);
  const next = merged.length ? merged : undefined;
  if (sameAdvertisedCommands(info.availableCommands, next)) return false;
  if (next) info.availableCommands = next;
  else delete info.availableCommands;
  return true;
}

/** Return `{ availableCommands }` only when non-empty, keeping event payloads clean. */
export function optionalCommandsField(commands: readonly NativeSessionAdvertisedCommand[]): {
  availableCommands?: NativeSessionAdvertisedCommand[];
} {
  return commands.length ? { availableCommands: [...commands] } : {};
}

/** True when a user prompt explicitly invokes `/compact` (with or without focus args). */
export function isInteractiveCompactCommand(text: string | undefined): boolean {
  return Boolean(text && /^\/compact(?:\s|$)/i.test(text.trim()));
}

/** Human-readable timeline confirmation emitted when Claude completes interactive `/compact`. */
export function formatClaudeCompactionNotice(evidence?: NativeContextCompactionEvidence): string {
  if (evidence?.preTokens !== undefined && evidence?.postTokens !== undefined) {
    return `Context compacted (${evidence.preTokens.toLocaleString('en-US')} → ${evidence.postTokens.toLocaleString('en-US')} tokens).`;
  }
  return 'Context compacted.';
}

/** Best-effort fail-open query for Pi RPC's `get_commands` catalog. */
export async function queryPiCommandsFailOpen(
  request: (record: Record<string, unknown>, timeoutMs: number) => Promise<unknown>,
  timeoutMs = 5_000,
): Promise<NativeSessionAdvertisedCommand[]> {
  try {
    return extractPiCommands(await request({ type: 'get_commands' }, timeoutMs));
  } catch (error) {
    // Older Pi builds may refuse or ignore `get_commands`, or exit while startup discovery is in flight.
    if (isExpectedPiCommandsError(error)) return [];
    throw error;
  }
}

/** Fire-and-forget Pi `get_commands` discovery returning a live reader for discovered commands. */
export function startPiCommandDiscovery(
  request: (record: Record<string, unknown>, timeoutMs: number) => Promise<unknown>,
  isClosed: () => boolean,
  onFound?: (commands: NativeSessionAdvertisedCommand[]) => void,
  onError?: (message: string) => void,
): () => NativeSessionAdvertisedCommand[] {
  let commands: NativeSessionAdvertisedCommand[] = [];
  void (async () => {
    try {
      const found = await queryPiCommandsFailOpen(request);
      if (isClosed() || !found.length) return;
      commands = found;
      onFound?.(commands);
    } catch (error) {
      // If Pi already exited, `session.closed` carries the failure; never surface an unhandled rejection.
      if (isClosed()) return;
      onError?.(
        `Pi command discovery failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  })();
  return () => commands;
}

/** Apply `session.started` metadata (`nativeId`, `sessionPath`, `availableCommands`) onto `info`. */
export function applySessionStartedEvent(
  info: NativeSessionInfo,
  event: {
    nativeId?: string;
    data?: Record<string, unknown>;
    availableCommands?: NativeSessionAdvertisedCommand[];
  },
  discoveredSkills: readonly NativeSessionAdvertisedCommand[] = [],
): void {
  if (event.nativeId) {
    info.nativeSessionId = event.nativeId;
    delete info.error;
    delete info.errorCode;
    delete info.errorUserAction;
  }
  if (typeof event.data?.sessionPath === 'string') info.nativeSessionPath = event.data.sessionPath;
  if (event.availableCommands?.length) {
    applySessionCommandsUpdate(info, discoveredSkills, event.availableCommands);
  }
}

/** Extract a string-array diagnostic field (e.g. `stdoutLines` / `stderrTail`) from a thrown error. */
export function extractErrorStringArray(error: unknown, key: string): string[] | undefined {
  if (!isRecord(error)) return undefined;
  const value = error[key];
  if (!Array.isArray(value)) return undefined;
  return value.filter((line): line is string => typeof line === 'string');
}
