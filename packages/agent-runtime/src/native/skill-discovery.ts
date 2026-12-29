import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import {
  isRacyStamp,
  NATIVE_SKILL_ARGUMENT_HINT_MAX_CHARS,
  NATIVE_SKILL_DESCRIPTION_MAX_CHARS,
  type NativeSessionAdvertisedCommand,
  type NativeSkillSource,
  normalizeSkillDescription,
} from '@farmslot/protocol';

import { blindNoSkills } from './model-questions.js';
import type { NativeAdapterSkillDiscovery } from './types.js';

const COMMAND_TOKEN_RE = /^[a-zA-Z0-9_.:-]+$/;
export const MAX_ADVERTISED_COMMANDS = 250;
const MAX_SKILL_FILE_BYTES = 64 * 1024;
const MAX_CACHED_ROOTS = 256;
const MAX_CACHED_SKILL_FILES = 2048;
const EXPECTED_SKILL_FS_ERRORS = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP']);
const DEFAULT_SKILL_ROOTS: ReadonlyArray<'.agents/skills' | '.claude/skills'> = [
  '.agents/skills',
  '.claude/skills',
];

export type DiscoveredSkill = NativeSessionAdvertisedCommand & { bundled?: true };

export interface ParsedSkillFrontmatter {
  name?: string;
  description?: string;
  argumentHint?: string;
}

export interface SkillDiscoveryCacheStats {
  dirReads: number;
  dirCacheHits: number;
  fileReads: number;
  fileCacheHits: number;
  cachedRoots: number;
  cachedFiles: number;
}

interface CachedSkillRoot {
  mtimeMs: number;
  ctimeMs: number;
  trusted: boolean;
  entries: readonly string[];
}

interface CachedSkillFile {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  trusted: boolean;
  parsed: ParsedSkillFrontmatter | null;
}

let bundledRootPath: string | undefined;
const skillRootCache = new Map<string, CachedSkillRoot>();
const skillFileCache = new Map<string, CachedSkillFile>();
const cacheCounters = {
  dirReads: 0,
  dirCacheHits: 0,
  fileReads: 0,
  fileCacheHits: 0,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isExpectedSkillFsError(error: unknown): boolean {
  const code = isRecord(error) ? error.code : undefined;
  return typeof code === 'string' && EXPECTED_SKILL_FS_ERRORS.has(code);
}

function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= limit) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

/** Clear in-memory directory and `SKILL.md` mtime caches (used in tests). */
export function clearSkillDiscoveryCache(): void {
  skillRootCache.clear();
  skillFileCache.clear();
  cacheCounters.dirReads = 0;
  cacheCounters.dirCacheHits = 0;
  cacheCounters.fileReads = 0;
  cacheCounters.fileCacheHits = 0;
}

/** Snapshot cache read/hit counters for mtime cache diagnostics and verification. */
export function getSkillDiscoveryCacheStats(): SkillDiscoveryCacheStats {
  return {
    ...cacheCounters,
    cachedRoots: skillRootCache.size,
    cachedFiles: skillFileCache.size,
  };
}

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
export function parseSkillFrontmatter(markdown: string): ParsedSkillFrontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match) return {};
  const lines = match[1]!.split(/\r?\n/);
  const result: ParsedSkillFrontmatter = {};
  let activeBlockKey: 'description' | 'argumentHint' | undefined;
  let blockLines: string[] = [];

  const flushBlock = () => {
    if (!activeBlockKey) return;
    const maxLen =
      activeBlockKey === 'description'
        ? NATIVE_SKILL_DESCRIPTION_MAX_CHARS
        : NATIVE_SKILL_ARGUMENT_HINT_MAX_CHARS;
    const joined = normalizeSkillDescription(blockLines.join(' '), maxLen);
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
      const value = normalizeSkillDescription(unquoteYamlScalar(rawValue), 120);
      if (value) result.name = value;
    } else if (key === 'description' || key === 'argument-hint' || key === 'argumenthint') {
      const targetKey = key === 'description' ? 'description' : 'argumentHint';
      const maxLen =
        targetKey === 'description'
          ? NATIVE_SKILL_DESCRIPTION_MAX_CHARS
          : NATIVE_SKILL_ARGUMENT_HINT_MAX_CHARS;
      if (/^[>|][+-]?$/.test(rawValue)) {
        activeBlockKey = targetKey;
        blockLines = [];
      } else {
        const value = normalizeSkillDescription(unquoteYamlScalar(rawValue), maxLen);
        if (value) result[targetKey] = value;
      }
    }
  }
  flushBlock();
  return result;
}

function readCachedRootEntries(root: string): readonly string[] | undefined {
  let rootStat;
  try {
    rootStat = statSync(root);
  } catch (error) {
    // Missing or unreadable optional skill roots are ignored without failing session start.
    if (isExpectedSkillFsError(error)) {
      skillRootCache.delete(root);
      return undefined;
    }
    throw error;
  }
  if (!rootStat.isDirectory()) {
    skillRootCache.delete(root);
    return undefined;
  }
  const now = Date.now();
  const cached = skillRootCache.get(root);
  if (
    cached &&
    cached.trusted &&
    cached.mtimeMs === rootStat.mtimeMs &&
    cached.ctimeMs === rootStat.ctimeMs
  ) {
    cacheCounters.dirCacheHits++;
    return cached.entries;
  }
  let dirEntries;
  try {
    dirEntries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    // Disappearing or unreadable optional skill roots are ignored without failing session start.
    if (isExpectedSkillFsError(error)) {
      skillRootCache.delete(root);
      return undefined;
    }
    throw error;
  }
  const entries = dirEntries
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  cacheCounters.dirReads++;
  setBoundedCache(
    skillRootCache,
    root,
    {
      mtimeMs: rootStat.mtimeMs,
      ctimeMs: rootStat.ctimeMs,
      trusted: !isRacyStamp(rootStat.mtimeMs, now),
      entries,
    },
    MAX_CACHED_ROOTS,
  );
  return entries;
}

function readCachedSkillFrontmatter(skillFile: string): ParsedSkillFrontmatter | undefined {
  let info;
  try {
    info = statSync(skillFile);
  } catch (error) {
    // Missing, dangling-symlink, or unreadable skill entries are skipped so discovery stays fail-open.
    if (isExpectedSkillFsError(error)) {
      skillFileCache.delete(skillFile);
      return undefined;
    }
    throw error;
  }
  if (!info.isFile()) {
    skillFileCache.delete(skillFile);
    return undefined;
  }
  const now = Date.now();
  const cached = skillFileCache.get(skillFile);
  if (
    cached &&
    cached.trusted &&
    cached.mtimeMs === info.mtimeMs &&
    cached.ctimeMs === info.ctimeMs &&
    cached.size === info.size &&
    cached.ino === info.ino
  ) {
    cacheCounters.fileCacheHits++;
    return cached.parsed ?? undefined;
  }
  const trusted = !isRacyStamp(info.mtimeMs, now);
  if (info.size > MAX_SKILL_FILE_BYTES) {
    setBoundedCache(
      skillFileCache,
      skillFile,
      {
        mtimeMs: info.mtimeMs,
        ctimeMs: info.ctimeMs,
        size: info.size,
        ino: info.ino,
        trusted,
        parsed: null,
      },
      MAX_CACHED_SKILL_FILES,
    );
    return undefined;
  }
  let content: string;
  try {
    content = readFileSync(skillFile, 'utf8');
  } catch (error) {
    // Disappearing or unreadable skill entries are skipped so discovery stays fail-open.
    if (isExpectedSkillFsError(error)) {
      skillFileCache.delete(skillFile);
      return undefined;
    }
    throw error;
  }
  const parsed = parseSkillFrontmatter(content);
  cacheCounters.fileReads++;
  setBoundedCache(
    skillFileCache,
    skillFile,
    {
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      size: info.size,
      ino: info.ino,
      trusted,
      parsed,
    },
    MAX_CACHED_SKILL_FILES,
  );
  return parsed;
}

function readSkillFromDirectory(
  skillDir: string,
  fallbackName: string,
  skillSource: NativeSkillSource,
  commandPrefix = '',
): NativeSessionAdvertisedCommand | undefined {
  const frontmatter = readCachedSkillFrontmatter(join(skillDir, 'SKILL.md'));
  if (!frontmatter) return undefined;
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
    skillSource,
  };
}

/** Every directory a skill counts as installed in for a chat at `cwd`. */
export function installedSkillRoots(cwd: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env.HOME || env.USERPROFILE || homedir();
  return [
    ...[cwd, ...(home ? [home] : [])].flatMap((base) =>
      DEFAULT_SKILL_ROOTS.map((root) => resolve(base, root)),
    ),
    bundledRoot(),
  ];
}

/**
 * Scan workspace and user skill directories for `SKILL.md` definitions using mtime caches.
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
  const candidates: Array<{ dir: string; skillSource: NativeSkillSource; bundled?: true }> = [
    ...roots.map((rel) => ({ dir: join(cwd, rel), skillSource: 'workspace' as const })),
    ...(home ? roots.map((rel) => ({ dir: join(home, rel), skillSource: 'user' as const })) : []),
  ];
  if (includeBundled) {
    candidates.push({ dir: bundledRoot(), skillSource: 'bundled', bundled: true });
  }
  const visitedRoots = new Set<string>();
  const discovered: DiscoveredSkill[] = [];
  const seenNames = new Set<string>();

  for (const candidate of candidates) {
    const root = resolve(candidate.dir);
    if (visitedRoots.has(root)) continue;
    visitedRoots.add(root);
    const entryNames = readCachedRootEntries(root);
    if (!entryNames) continue;
    for (const entryName of entryNames) {
      const skill = readSkillFromDirectory(
        join(root, entryName),
        entryName,
        candidate.skillSource,
        commandPrefix,
      );
      if (!skill) continue;
      const key = skill.name.toLowerCase();
      if (seenNames.has(key)) continue;
      seenNames.add(key);
      discovered.push(candidate.bundled ? { ...skill, bundled: true } : skill);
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

/** Workers retain runner-specific roots. Read-only and no-skill launches skip all discovery. */
export function discoverAdapterSkills(
  skillDiscovery: NativeAdapterSkillDiscovery | undefined,
  {
    cwd,
    env,
    readOnly,
    standalone,
  }: { cwd: string; env?: NodeJS.ProcessEnv; readOnly: boolean; standalone: boolean },
): DiscoveredSkill[] {
  if (readOnly || blindNoSkills(env) || (!standalone && !skillDiscovery)) return [];
  return discoverWorkspaceSkillCommands(cwd, env, skillDiscovery ?? { roots: [] }, standalone);
}
