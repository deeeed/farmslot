import path from 'node:path';

export interface PackScopeEntry {
  rel: string;
  content: Buffer | string;
}

export interface PackManifestScope {
  /** Exact files explicitly owned by the pack manifest (`pack.json` and hook-referenced scripts). */
  files: Set<string>;
  /** Pack directories whose runtime trees are validated (`projects/` and hook-referenced dirs). */
  dirs: Set<string>;
  /** Files explicitly executed by `pack.json` hooks (validated even when named like docs). */
  executedFiles: Set<string>;
}

export const CONTROL_TEST_FILE = /(?:^|\/)[^/]+\.(?:test|spec)\.(?:[cm]?[jt]sx?|sh|bats|py)$/;
const RUNTIME_CONTENT_DIR = /(?:^|\/)(?:templates|fixtures|\.execution-template-catalog)\//i;
const DOCS_DIR = /^(?:projects\/[^/]+\/)?docs\//i;
const DOC_EXTENSION = /\.(?:md|mdx|markdown|html?|txt|rst|adoc|css|svg)$/i;
const DOC_BASENAME =
  /^(?:readme|changelog|contributing|code_of_conduct|security|license)(?:\.(?:md|mdx|markdown|html?|txt|rst|adoc))?$/i;
const HTML_FILE = /\.html?$/i;
const SHELL_TOKEN = /"((?:\\.|[^"\\])*)"|'([^']*)'|([;&|()<>]+)|([^\s;&|()<>'"]+)/g;
const DYNAMIC_PATH_REF = /(?:[)}]|\$[A-Za-z_][A-Za-z0-9_]*)\/([^\s"'`;|&<>()]+)/g;
const SHELL_EXECUTORS = new Set([
  'bash',
  'sh',
  'zsh',
  'dash',
  'ksh',
  'node',
  'tsx',
  'python',
  'python3',
  'source',
  '.',
  'exec',
]);
const FRONTMATTER_DEBRIEF_PROMPT =
  /^[ \t]*debriefPromptFile\s*:\s*['"]?([^'"\r\n#]+?)['"]?\s*(?:#.*)?$/m;
const MAX_SYMLINK_HOPS = 10;

function normalizePackPath(file: string): string {
  return file.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
}

/** Human documentation and static HTML stay pack-owned, but are not runtime pack config. */
export function isPackDocumentationFile(file: string): boolean {
  const normalized = normalizePackPath(file);
  const base = path.posix.basename(normalized);
  if (base === 'project.json' || base === 'pack.json') return false;
  if (RUNTIME_CONTENT_DIR.test(normalized)) return false;
  if (HTML_FILE.test(normalized)) return true;
  if (DOCS_DIR.test(normalized) && DOC_EXTENSION.test(normalized)) return true;
  return DOC_BASENAME.test(base);
}

function normalizeRelativePackPath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = path.posix.normalize(value.replaceAll('\\', '/')).replace(/\/+$/, '');
  if (!cleaned || cleaned === '.' || cleaned.startsWith('/') || cleaned.startsWith('..')) {
    return null;
  }
  return cleaned;
}

function resolveRelativePackPath(baseDir: string, raw: string): string | null {
  if (!raw || raw.startsWith('/')) return null;
  return normalizeRelativePackPath(baseDir ? path.posix.join(baseDir, raw) : raw);
}

/** Resolve in-pack relative symlinks (including directory links) against owned entries only. */
function resolveInPackPath(
  candidate: string,
  entriesByPath: ReadonlyMap<string, PackScopeEntry>,
): string | null {
  let current = candidate;
  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop++) {
    const parts = current.split('/');
    let rewritten = false;
    for (let i = 0; i < parts.length; i++) {
      const prefix = parts.slice(0, i + 1).join('/');
      const entry = entriesByPath.get(prefix);
      if (!entry || typeof entry.content !== 'string') continue;
      const target = entry.content.slice('symlink:'.length);
      const parent = i === 0 ? '' : parts.slice(0, i).join('/');
      const rest = parts.slice(i + 1).join('/');
      const joined = rest ? path.posix.join(target, rest) : target;
      const resolved = resolveRelativePackPath(parent, joined);
      if (!resolved) return null;
      current = resolved;
      rewritten = true;
      break;
    }
    if (!rewritten) return current;
  }
  return null;
}

function globStaticDir(token: string, baseDir: string): string | null {
  if (!/[*?[]/.test(token) || !token.includes('/')) return null;
  const parts = token.replaceAll('\\', '/').split('/');
  const staticParts: string[] = [];
  for (const part of parts) {
    if (/[*?[]/.test(part)) break;
    staticParts.push(part);
  }
  return resolveRelativePackPath(baseDir, staticParts.join('/'));
}

type ShellPiece = { kind: 'sep' } | { kind: 'word'; value: string; quoted: boolean };

function tokenizeShellCommand(command: string): ShellPiece[] {
  const pieces: ShellPiece[] = [];
  for (const match of command.matchAll(SHELL_TOKEN)) {
    if (match[1] !== undefined) {
      pieces.push({ kind: 'word', value: match[1].replace(/\\(.)/g, '$1'), quoted: true });
    } else if (match[2] !== undefined) {
      pieces.push({ kind: 'word', value: match[2], quoted: true });
    } else if (match[3] !== undefined) {
      pieces.push({ kind: 'sep' });
    } else if (match[4] !== undefined) {
      pieces.push({ kind: 'word', value: match[4], quoted: false });
    }
  }
  return pieces;
}

interface HookScanState {
  entriesByPath: ReadonlyMap<string, PackScopeEntry>;
  dirPaths: ReadonlySet<string>;
  scope: PackManifestScope;
  visited: Set<string>;
  queue: Array<{ rel: string; cwd: string }>;
}

function enqueueHookFile(rel: string, executed: boolean, cwd: string, state: HookScanState): void {
  state.scope.files.add(rel);
  if (executed) state.scope.executedFiles.add(rel);
  const key = `${rel}\0${cwd}`;
  if (state.visited.has(key)) return;
  state.visited.add(key);
  state.queue.push({ rel, cwd });
}

function addHookToken(
  token: string,
  prev: string,
  executed: boolean,
  cwd: string,
  baseDirs: readonly string[],
  state: HookScanState,
): { matched: boolean; nextDir?: string } {
  if (!token || token.startsWith('-') || token.includes('://') || token.includes('{{')) {
    return { matched: false };
  }
  let matched = false;
  let nextDir: string | undefined;
  for (const baseDir of baseDirs) {
    const globDir = globStaticDir(token, baseDir);
    if (globDir && state.dirPaths.has(globDir)) {
      state.scope.dirs.add(globDir);
      matched = true;
    }
    const rawResolved = resolveRelativePackPath(baseDir, token);
    if (!rawResolved) continue;
    const resolved = resolveInPackPath(rawResolved, state.entriesByPath) ?? rawResolved;
    if (state.entriesByPath.has(resolved)) {
      enqueueHookFile(resolved, executed, cwd, state);
      matched = true;
    } else if (
      (resolved.includes('/') || prev === 'cd' || prev === 'pushd') &&
      state.dirPaths.has(resolved)
    ) {
      state.scope.dirs.add(resolved);
      if (prev === 'cd' || prev === 'pushd') nextDir = resolved;
      matched = true;
    }
  }
  return { matched, nextDir };
}

function uniqueBases(cwd: string, baseDir: string): string[] {
  return [...new Set([cwd, baseDir, ''])];
}

function scanCommandTokens(
  command: string,
  baseDir: string,
  initialCwd: string,
  state: HookScanState,
): void {
  let cwd = initialCwd;
  for (const match of command.matchAll(DYNAMIC_PATH_REF)) {
    addHookToken(match[1], '', true, cwd, uniqueBases(cwd, baseDir), state);
  }
  let prev = '';
  let commandPos = true;
  let executorSeen = false;
  for (const piece of tokenizeShellCommand(command)) {
    if (piece.kind === 'sep') {
      prev = '';
      commandPos = true;
      executorSeen = false;
      continue;
    }
    const { value, quoted } = piece;
    if (commandPos && /^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) {
      const rhs = value.slice(value.indexOf('=') + 1);
      addHookToken(rhs, prev, false, cwd, uniqueBases(cwd, baseDir), state);
      prev = value;
      continue;
    }
    const isExecutorArg = executorSeen && !value.startsWith('-');
    const executed = commandPos || isExecutorArg;
    const parts = value.includes('=') ? [value, value.slice(value.indexOf('=') + 1)] : [value];
    let matched = false;
    for (const part of parts) {
      const result = addHookToken(part, prev, executed, cwd, uniqueBases(cwd, baseDir), state);
      if (result.matched) matched = true;
      if (result.nextDir) cwd = result.nextDir;
    }
    // Only recurse into quoted strings evaluated as shell commands (e.g. `bash -c '...'`),
    // never ordinary message arguments like `echo "docs/guide.md is optional"`.
    if (quoted && !matched && /^-[a-z]*c$/.test(prev) && /[\s;&|()<>]/.test(value)) {
      scanCommandTokens(value, baseDir, cwd, state);
    }
    if (commandPos) {
      executorSeen = SHELL_EXECUTORS.has(path.posix.basename(value));
      commandPos = value === 'env';
    } else if (isExecutorArg) {
      executorSeen = false;
    }
    prev = value;
  }
}

function collectHookTargets(
  hooks: Record<string, unknown>,
  entriesByPath: ReadonlyMap<string, PackScopeEntry>,
  dirPaths: ReadonlySet<string>,
  scope: PackManifestScope,
): void {
  const state: HookScanState = {
    entriesByPath,
    dirPaths,
    scope,
    visited: new Set(),
    queue: [],
  };
  for (const command of Object.values(hooks)) {
    if (typeof command !== 'string') continue;
    scanCommandTokens(command, '', '', state);
  }
  while (state.queue.length > 0) {
    const { rel: hookRel, cwd } = state.queue.shift()!;
    const entry = entriesByPath.get(hookRel);
    if (!entry) continue;
    const baseDir = path.posix.dirname(hookRel);
    const resolvedBase = baseDir === '.' ? '' : baseDir;
    if (typeof entry.content === 'string') {
      const resolved = resolveInPackPath(hookRel, entriesByPath);
      if (resolved && entriesByPath.has(resolved)) {
        enqueueHookFile(resolved, state.scope.executedFiles.has(hookRel), cwd, state);
      }
      continue;
    }
    if (entry.content.includes(0)) continue;
    if (!state.scope.executedFiles.has(hookRel) && isPackDocumentationFile(hookRel)) continue;
    for (const line of entry.content.toString('utf8').split(/\r?\n/)) {
      if (line.trimStart().startsWith('#')) continue;
      scanCommandTokens(line, resolvedBase, cwd, state);
    }
  }
}

function templateFrontmatterDebriefPrompt(content: string): string | null {
  const text = content.startsWith('\uFEFF') ? content.slice(1) : content;
  if (!text.startsWith('---\n') && !text.startsWith('---\r\n')) return null;
  const end = text.indexOf('\n---', 3);
  if (end < 0) return null;
  const match = FRONTMATTER_DEBRIEF_PROMPT.exec(text.slice(3, end));
  return match?.[1]?.trim() || null;
}

function projectBaseForEntry(rel: string): string {
  const match = /^(projects\/[^/]+)\//.exec(rel);
  return match ? match[1] : '';
}

function templateSourceProjectDir(source: unknown): string | null {
  if (!source || typeof source !== 'object') return null;
  const record = source as { root?: unknown; subpath?: unknown };
  const projectPath =
    record.root && typeof record.root === 'object'
      ? (record.root as { projectPath?: unknown }).projectPath
      : undefined;
  if (typeof projectPath !== 'string') return null;
  return typeof record.subpath === 'string' && record.subpath
    ? path.posix.join(projectPath, record.subpath)
    : projectPath;
}

function collectProjectJsonRuntimePaths(
  entry: PackScopeEntry,
  entriesByPath: ReadonlyMap<string, PackScopeEntry>,
  declared: Pick<PackManifestScope, 'files' | 'dirs'>,
): void {
  if (typeof entry.content === 'string' || path.posix.basename(entry.rel) !== 'project.json') {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(entry.content.toString('utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  const projectDir = path.posix.dirname(entry.rel);
  const baseDir = projectDir === '.' ? '' : projectDir;
  const project = parsed as {
    execution_templates?: { sources?: unknown };
    debrief?: { prompt_file?: unknown };
  };
  for (const source of Array.isArray(project.execution_templates?.sources)
    ? project.execution_templates.sources
    : []) {
    const joined = templateSourceProjectDir(source);
    const rawResolved = joined ? resolveRelativePackPath(baseDir, joined) : null;
    if (!rawResolved) continue;
    declared.dirs.add(resolveInPackPath(rawResolved, entriesByPath) ?? rawResolved);
  }
  const promptFile = project.debrief?.prompt_file;
  if (typeof promptFile === 'string') {
    const rawResolved = resolveRelativePackPath(baseDir, promptFile);
    if (rawResolved) {
      declared.files.add(resolveInPackPath(rawResolved, entriesByPath) ?? rawResolved);
    }
  }
}

/**
 * Runtime files and directories explicitly declared by `project.json` or template frontmatter
 * (e.g. template catalogs or debrief prompt paths) stay validated even under `docs/`.
 */
export function collectDeclaredProjectRuntimePaths(
  entries: readonly PackScopeEntry[],
): Omit<PackManifestScope, 'executedFiles'> {
  const entriesByPath = new Map(entries.map((entry) => [entry.rel, entry]));
  const declared = { files: new Set<string>(), dirs: new Set<string>() };
  for (const entry of entries) collectProjectJsonRuntimePaths(entry, entriesByPath, declared);
  for (const entry of entries) {
    if (
      typeof entry.content === 'string' ||
      entry.content.includes(0) ||
      !entry.rel.endsWith('.md')
    ) {
      continue;
    }
    if (!RUNTIME_CONTENT_DIR.test(entry.rel) && !inPackManifestScope(entry.rel, declared)) continue;
    const debriefFile = templateFrontmatterDebriefPrompt(entry.content.toString('utf8'));
    if (!debriefFile) continue;
    const rawResolved = resolveRelativePackPath(projectBaseForEntry(entry.rel), debriefFile);
    if (rawResolved) {
      declared.files.add(resolveInPackPath(rawResolved, entriesByPath) ?? rawResolved);
    }
  }
  return declared;
}

/**
 * A multi-project pack repository (with a valid `pack.json` and no root `project.json`) only ships
 * `pack.json`, its `projects/` trees and any files/directories executed by `pack.json` hooks.
 * Repo-level docs, interactive UIs and standalone operator helpers outside that surface stay in
 * pack hashes without falsely failing pack admission.
 */
export function packManifestScope(entries: readonly PackScopeEntry[]): PackManifestScope | null {
  if (entries.some((entry) => entry.rel === 'project.json')) return null;
  const manifest = entries.find((entry) => entry.rel === 'pack.json');
  if (!manifest || typeof manifest.content === 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifest.content.toString('utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const pack = parsed as { projects?: unknown; hooks?: unknown };
  if (!Array.isArray(pack.projects) || pack.projects.length === 0) return null;
  const scope: PackManifestScope = {
    files: new Set(['pack.json']),
    dirs: new Set(['projects']),
    executedFiles: new Set(),
  };
  for (const project of pack.projects) {
    if (!project || typeof project !== 'object') continue;
    const dir = normalizeRelativePackPath((project as { dir?: unknown }).dir);
    if (dir && dir !== 'projects' && !dir.startsWith('projects/')) scope.dirs.add(dir);
  }
  if (pack.hooks && typeof pack.hooks === 'object' && !Array.isArray(pack.hooks)) {
    const entriesByPath = new Map<string, PackScopeEntry>();
    const dirPaths = new Set<string>();
    for (const entry of entries) {
      entriesByPath.set(entry.rel, entry);
      for (
        let dir = path.posix.dirname(entry.rel);
        dir !== '.' && dir !== '';
        dir = path.posix.dirname(dir)
      ) {
        dirPaths.add(dir);
      }
    }
    collectHookTargets(pack.hooks as Record<string, unknown>, entriesByPath, dirPaths, scope);
  }
  return scope;
}

export function inPackManifestScope(
  rel: string,
  scope: Pick<PackManifestScope, 'files' | 'dirs'>,
): boolean {
  if (scope.files.has(rel)) return true;
  for (let dir = rel; dir !== '.' && dir !== ''; dir = path.posix.dirname(dir)) {
    if (scope.dirs.has(dir)) return true;
  }
  return false;
}
