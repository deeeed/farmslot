import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import type {
  NativeContextCompactionEvidence,
  NativeSessionAdvertisedCommand,
  NativeSessionCommandSource,
  NativeSessionInfo,
} from '@farmslot/protocol';

import { NativeRequestRefused } from './process.js';
import type { NativeAdapterSkillDiscovery } from './types.js';

const COMMAND_TOKEN_RE = /^[a-zA-Z0-9_.:-]+$/;
const MAX_ADVERTISED_COMMANDS = 250;
let bundledRootPath: string | undefined;
/**
 * Both source and deployed hosts load skills beside the runtime, never from the chat cwd.
 * Resolved on first bundled discovery, so importers that never discover bundled skills
 * (`farmslot --version`, `farmslot-agent`) do not need `@farmslot/skills`. A host that
 * discovers bundled skills without it installed fails here, loudly.
 */
function bundledRoot(): string {
  bundledRootPath ??= join(
    dirname(createRequire(import.meta.url).resolve('@farmslot/skills/package.json')),
    'skills',
  );
  return bundledRootPath;
}
type DiscoveredSkill = NativeSessionAdvertisedCommand & { bundled?: true };
const MAX_SKILL_FILE_BYTES = 64 * 1024;
const MAX_DESCRIPTION_CHARS = 240;
const EXPECTED_SKILL_FS_ERRORS = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP']);
const DEFAULT_SKILL_ROOTS: ReadonlyArray<'.agents/skills' | '.claude/skills'> = [
  '.agents/skills',
  '.claude/skills',
];

function isExpectedSkillFsError(error: unknown): boolean {
  const code = isRecord(error) ? error.code : undefined;
  return typeof code === 'string' && EXPECTED_SKILL_FS_ERRORS.has(code);
}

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

function cleanSingleLine(value: unknown, maxLength = MAX_DESCRIPTION_CHARS): string | undefined {
  if (typeof value !== 'string') return undefined;
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  return collapsed.length <= maxLength ? collapsed : `${collapsed.slice(0, maxLength - 1)}…`;
}

export function normalizeAdvertisedCommandName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().replace(/^\/+/, '');
  if (!normalized || normalized.length > 120 || !COMMAND_TOKEN_RE.test(normalized)) {
    return undefined;
  }
  return normalized;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Parse minimal YAML frontmatter (`name`, `description`, `argument-hint`) from a `SKILL.md` file. */
export function parseSkillFrontmatter(markdown: string): {
  name?: string;
  description?: string;
  argumentHint?: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match) return {};
  const lines = match[1]!.split(/\r?\n/);
  const result: { name?: string; description?: string; argumentHint?: string } = {};
  let activeBlockKey: 'description' | 'argumentHint' | undefined;
  let blockLines: string[] = [];

  const flushBlock = () => {
    if (!activeBlockKey) return;
    const joined = cleanSingleLine(blockLines.join(' '));
    if (joined) result[activeBlockKey] = joined;
    activeBlockKey = undefined;
    blockLines = [];
  };

  for (const line of lines) {
    if (activeBlockKey) {
      if (/^[ \t]+/.test(line) || line.trim() === '') {
        if (line.trim()) blockLines.push(line.trim());
        continue;
      }
      flushBlock();
    }
    const field = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!field) continue;
    const key = field[1]!.toLowerCase();
    const rawValue = field[2]!.trim();
    if (key === 'name') {
      const value = cleanSingleLine(unquoteYamlScalar(rawValue), 120);
      if (value) result.name = value;
    } else if (key === 'description' || key === 'argument-hint' || key === 'argumenthint') {
      const targetKey = key === 'description' ? 'description' : 'argumentHint';
      if (/^[>|][+-]?$/.test(rawValue)) {
        activeBlockKey = targetKey;
        blockLines = [];
      } else {
        const value = cleanSingleLine(unquoteYamlScalar(rawValue));
        if (value) result[targetKey] = value;
      }
    }
  }
  flushBlock();
  return result;
}

function readSkillFromDirectory(
  skillDir: string,
  fallbackName: string,
  commandPrefix = '',
): NativeSessionAdvertisedCommand | undefined {
  const skillFile = join(skillDir, 'SKILL.md');
  try {
    const info = statSync(skillFile);
    if (!info.isFile() || info.size > MAX_SKILL_FILE_BYTES) return undefined;
    const content = readFileSync(skillFile, 'utf8');
    const frontmatter = parseSkillFrontmatter(content);
    const baseName = normalizeAdvertisedCommandName(frontmatter.name ?? fallbackName);
    if (!baseName) return undefined;
    const prefixed =
      commandPrefix && !baseName.toLowerCase().startsWith(commandPrefix.toLowerCase())
        ? `${commandPrefix}${baseName}`
        : baseName;
    const name = normalizeAdvertisedCommandName(prefixed);
    if (!name) return undefined;
    return {
      name,
      ...(frontmatter.description ? { description: frontmatter.description } : {}),
      ...(frontmatter.argumentHint ? { argumentHint: frontmatter.argumentHint } : {}),
      source: 'skill',
    };
  } catch (error) {
    // Missing, dangling-symlink, or unreadable skill entries are skipped so discovery stays fail-open.
    if (isExpectedSkillFsError(error)) return undefined;
    throw error;
  }
}

/**
 * Scan workspace and user skill directories for `SKILL.md` definitions.
 * Workspace skills take precedence over user skills on name collisions.
 */
export function discoverWorkspaceSkillCommands(
  cwd: string,
  env?: NodeJS.ProcessEnv,
  options?: Partial<NativeAdapterSkillDiscovery>,
  includeBundled = false,
): DiscoveredSkill[] {
  const roots = options?.roots ?? DEFAULT_SKILL_ROOTS;
  const commandPrefix = options?.commandPrefix ?? '';
  const home = env?.HOME || env?.USERPROFILE || homedir();
  const baseDirs = [cwd, ...(home ? [home] : [])];
  const candidates = baseDirs.flatMap((base) => roots.map((rel) => join(base, rel)));
  const bundled = includeBundled ? bundledRoot() : undefined;
  if (bundled) candidates.push(bundled);
  const visitedRoots = new Set<string>();
  const discovered: DiscoveredSkill[] = [];
  const seenNames = new Set<string>();

  for (const candidate of candidates) {
    const root = resolve(candidate);
    if (visitedRoots.has(root) || !existsSync(root)) continue;
    visitedRoots.add(root);
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch (error) {
      // Unreadable or disappearing optional skill roots are ignored without failing session start.
      if (isExpectedSkillFsError(error)) continue;
      throw error;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skill = readSkillFromDirectory(join(root, entry.name), entry.name, commandPrefix);
      if (!skill) continue;
      const key = skill.name.toLowerCase();
      if (seenNames.has(key)) continue;
      seenNames.add(key);
      discovered.push(candidate === bundled ? { ...skill, bundled: true } : skill);
      if (discovered.length >= MAX_ADVERTISED_COMMANDS) return discovered;
    }
  }
  return discovered;
}

export function appendSkillInstructions(hint?: string) {
  return hint ? ['--append-system-prompt', hint] : [];
}

export function bundledSkillInstructions(skills: readonly DiscoveredSkill[]) {
  const names = skills.filter((s) => s.bundled).map((s) => s.name.replace(/^skill:/, ''));
  if (!names.length) return;
  return `Farmslot skills: ${names.join(', ')}. Read ${bundledRoot()}/<name>/SKILL.md when relevant. For shared artifacts use farmslot drop --file <path> --json and link viewUrl in chat. Preserve FARMSLOT_SESSION_LABEL for attribution.`;
}

export function resolveBundledSkill(text: string, skills?: readonly DiscoveredSkill[]) {
  const name = /^\/([^\s]+)(?:\s|$)/.exec(text)?.[1];
  if (!name) return text;
  const match = skills?.find((skill) => skill.name === name);
  const file = match?.bundled && join(bundledRoot(), match.name.replace(/^skill:/, ''), 'SKILL.md');
  return file ? `Read and apply ${file} for this request:\n${text}` : text;
}

/** Workers retain runner-specific roots. Read-only launches skip all discovery. */
export function discoverAdapterSkills(
  skillDiscovery: NativeAdapterSkillDiscovery | undefined,
  {
    cwd,
    env,
    readOnly,
    standalone,
  }: { cwd: string; env?: NodeJS.ProcessEnv; readOnly: boolean; standalone: boolean },
): DiscoveredSkill[] {
  if (readOnly || (!standalone && !skillDiscovery)) return [];
  return discoverWorkspaceSkillCommands(cwd, env, skillDiscovery ?? { roots: [] }, standalone);
}

/**
 * Merge advertised command lists in priority order, deduplicating case-insensitively while
 * enriching missing descriptions or argument hints from later lists.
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
      const description = cleanSingleLine(raw.description);
      const argumentHint = cleanSingleLine(raw.argumentHint, 80);
      const key = name.toLowerCase();
      const existing = byKey.get(key);
      if (existing) {
        if (existing.source !== 'skill' && raw.source === 'skill') existing.source = 'skill';
        if (!existing.description && description) existing.description = description;
        if (!existing.argumentHint && argumentHint) existing.argumentHint = argumentHint;
        continue;
      }
      if (ordered.length >= MAX_ADVERTISED_COMMANDS) break;
      const entry: NativeSessionAdvertisedCommand = {
        name,
        source: raw.source,
        ...(description ? { description } : {}),
        ...(argumentHint ? { argumentHint } : {}),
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
    const description = cleanSingleLine(item.description);
    const argumentHint = cleanSingleLine(
      item.argumentHint ?? item.argument_hint ?? input?.hint,
      80,
    );
    results.push({
      name,
      source,
      ...(description ? { description } : {}),
      ...(argumentHint ? { argumentHint } : {}),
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
      x.argumentHint !== y.argumentHint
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
