// Declarative project `requires` (project.json): parse, evaluate and scaffold.
//
// One evaluator feeds `farmslot init`, `farmslot doctor --json` and the gateway's
// `gateway.doctor` readiness section, so every surface reports the same checks.
// Evaluation reads the machine only through the injected probe.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { readJsonFile } from './json-file-cache.js';
import { memoizeRequiresToolProbe } from './pack-requires-cache.js';

export type RequiresScope = 'gateway' | 'node' | 'both';

export interface RequiredTool {
  command: string;
  minVersion?: string;
  versionArgs?: string[];
  install?: string;
  hint?: string;
}

export interface RequiredEnv {
  name: string;
  scope?: RequiresScope;
  required?: boolean;
  detect?: string[];
  hint?: string;
}

export interface RequiredFile {
  path: string;
  sample?: string;
  secret?: boolean;
  hint?: string;
}

export interface ProjectRequires {
  tools?: RequiredTool[];
  env?: RequiredEnv[];
  files?: RequiredFile[];
}

export type ReadinessStatus = 'green' | 'yellow' | 'red';

export interface ReadinessCheck {
  id: string;
  kind: 'tool' | 'env' | 'file' | 'requires';
  name: string;
  status: ReadinessStatus;
  detail: string;
  /** Exact shell command that resolves the finding, when one exists. */
  fix?: string;
  hint?: string;
}

export interface ProjectReadiness {
  project: string;
  status: ReadinessStatus;
  checks: ReadinessCheck[];
}

export interface ReadinessReport {
  status: ReadinessStatus;
  projectsDir: string;
  projects: ProjectReadiness[];
  summary: Record<ReadinessStatus, number>;
}

export interface ToolProbeResult {
  /** ok: the version command exited 0; missing: not on PATH; failed: it ran and failed. */
  status: 'ok' | 'missing' | 'failed';
  /** Combined stdout/stderr of the version command. */
  output: string;
  /** Exit code (or signal) when status is failed. */
  failure?: string;
}

export type ProbeEnv = Readonly<Record<string, string | undefined>>;

export interface RequiresProbe {
  toolVersion(command: string, args: string[]): Promise<ToolProbeResult>;
  /** The environment each runtime actually has. A scope the probe cannot read is absent. */
  env: Partial<Record<'gateway' | 'node', ProbeEnv>>;
  /** Shown with env findings, e.g. "this shell" or "gateway process". */
  envSource: string;
  exists(file: string): boolean;
  homeDir: string;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VERSION = /^\d+(\.\d+)*$/;
const SCOPES: readonly RequiresScope[] = ['gateway', 'node', 'both'];
const TOOL_KEYS = ['command', 'minVersion', 'versionArgs', 'install', 'hint'];
const ENV_KEYS = ['name', 'scope', 'required', 'detect', 'hint'];
const FILE_KEYS = ['path', 'sample', 'secret', 'hint'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

function unknownKeys(entry: Record<string, unknown>, allowed: string[], at: string): string[] {
  return Object.keys(entry)
    .filter((key) => !allowed.includes(key))
    .map((key) => `${at}.${key} is not a supported field`);
}

function optionalString(entry: Record<string, unknown>, key: string, at: string): string[] {
  return entry[key] === undefined || isNonEmptyString(entry[key])
    ? []
    : [`${at}.${key} must be a non-empty string`];
}

function toolErrors(entry: Record<string, unknown>, at: string): string[] {
  const errors = unknownKeys(entry, TOOL_KEYS, at);
  if (!isNonEmptyString(entry.command)) errors.push(`${at}.command must be a non-empty string`);
  if (
    entry.minVersion !== undefined &&
    !(typeof entry.minVersion === 'string' && VERSION.test(entry.minVersion))
  ) {
    errors.push(`${at}.minVersion must be a dotted numeric version such as 1.2.0`);
  }
  if (entry.versionArgs !== undefined && !isStringArray(entry.versionArgs)) {
    errors.push(`${at}.versionArgs must be an array of non-empty strings`);
  }
  return [...errors, ...optionalString(entry, 'install', at), ...optionalString(entry, 'hint', at)];
}

function envErrors(entry: Record<string, unknown>, at: string): string[] {
  const errors = unknownKeys(entry, ENV_KEYS, at);
  if (!(typeof entry.name === 'string' && ENV_NAME.test(entry.name))) {
    errors.push(`${at}.name must be an environment variable name`);
  }
  if (entry.scope !== undefined && !SCOPES.includes(entry.scope as RequiresScope)) {
    errors.push(`${at}.scope must be one of ${SCOPES.join(', ')}`);
  }
  if (entry.required !== undefined && typeof entry.required !== 'boolean') {
    errors.push(`${at}.required must be a boolean`);
  }
  if (entry.detect !== undefined && !isStringArray(entry.detect)) {
    errors.push(`${at}.detect must be an array of non-empty paths`);
  }
  return [...errors, ...optionalString(entry, 'hint', at)];
}

function fileErrors(entry: Record<string, unknown>, at: string): string[] {
  const errors = unknownKeys(entry, FILE_KEYS, at);
  if (!isNonEmptyString(entry.path)) errors.push(`${at}.path must be a non-empty string`);
  if (entry.secret !== undefined && typeof entry.secret !== 'boolean') {
    errors.push(`${at}.secret must be a boolean`);
  }
  return [...errors, ...optionalString(entry, 'sample', at), ...optionalString(entry, 'hint', at)];
}

const SECTIONS = {
  tools: toolErrors,
  env: envErrors,
  files: fileErrors,
} as const;

/** Structural validation matching schemas/project.schema.json `requires`. */
export function parseProjectRequires(value: unknown): {
  requires: ProjectRequires | null;
  errors: string[];
} {
  if (value === undefined) return { requires: null, errors: [] };
  if (!isRecord(value)) return { requires: null, errors: ['requires must be an object'] };
  const errors = unknownKeys(value, Object.keys(SECTIONS), 'requires');
  for (const [section, validate] of Object.entries(SECTIONS)) {
    const entries = value[section];
    if (entries === undefined) continue;
    if (!Array.isArray(entries)) {
      errors.push(`requires.${section} must be an array`);
      continue;
    }
    entries.forEach((entry, index) => {
      const at = `requires.${section}[${index}]`;
      errors.push(...(isRecord(entry) ? validate(entry, at) : [`${at} must be an object`]));
    });
  }
  return errors.length > 0
    ? { requires: null, errors }
    : { requires: value as ProjectRequires, errors: [] };
}

/** First dotted version number in a tool's version output. */
export function extractVersion(output: string): string | null {
  return /(\d+(?:\.\d+)+)/.exec(output)?.[1] ?? null;
}

export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return Math.sign(diff);
  }
  return 0;
}

export function expandRequiresPath(file: string, homeDir: string, baseDir: string): string {
  const expanded =
    file === '~' ? homeDir : file.startsWith('~/') ? path.join(homeDir, file.slice(2)) : file;
  return path.resolve(baseDir, expanded);
}

function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

export function worstStatus(statuses: ReadinessStatus[]): ReadinessStatus {
  if (statuses.includes('red')) return 'red';
  return statuses.includes('yellow') ? 'yellow' : 'green';
}

async function toolCheck(
  project: string,
  tool: RequiredTool,
  probe: RequiresProbe,
): Promise<ReadinessCheck> {
  const base = { id: `${project}:tool:${tool.command}`, kind: 'tool' as const, name: tool.command };
  const fix = tool.install;
  const hint = tool.hint;
  const args = tool.versionArgs ?? ['--version'];
  const result = await probe.toolVersion(tool.command, args);
  if (result.status === 'missing') {
    return { ...base, status: 'red', detail: `${tool.command} not found on PATH`, fix, hint };
  }
  // A failed version command proves the binary exists, never which version it is.
  if (result.status === 'failed') {
    return {
      ...base,
      status: 'yellow',
      detail: `${[tool.command, ...args].join(' ')} failed (${result.failure ?? 'unknown failure'}); version not checked`,
      fix,
      hint,
    };
  }
  if (!tool.minVersion) return { ...base, status: 'green', detail: `${tool.command} found` };
  const version = extractVersion(result.output);
  if (!version) {
    return {
      ...base,
      status: 'yellow',
      detail: `${tool.command} version unknown (requires >= ${tool.minVersion})`,
      fix,
      hint,
    };
  }
  if (compareVersions(version, tool.minVersion) < 0) {
    return {
      ...base,
      status: 'red',
      detail: `${tool.command} ${version} is older than required ${tool.minVersion}`,
      fix,
      hint,
    };
  }
  return { ...base, status: 'green', detail: `${tool.command} ${version} (>= ${tool.minVersion})` };
}

function envCheck(
  project: string,
  entry: RequiredEnv,
  probe: RequiresProbe,
  projectDir: string,
): ReadinessCheck {
  const scope = entry.scope ?? 'both';
  const base = { id: `${project}:env:${entry.name}`, kind: 'env' as const, name: entry.name };
  const candidates = (entry.detect ?? []).map((candidate) =>
    expandRequiresPath(candidate, probe.homeDir, projectDir),
  );
  const runtimes = scope === 'both' ? (['gateway', 'node'] as const) : ([scope] as const);
  const graded = runtimes.map((runtime) => {
    const env = probe.env[runtime];
    return env
      ? envValueCheck(entry, env[entry.name]?.trim(), candidates, probe, projectDir)
      : null;
  });
  const known = graded.filter((check): check is EnvGrade => check !== null);
  const unknown = runtimes.filter((_, index) => graded[index] === null);
  const where = `${probe.envSource}, scope ${scope}`;
  // The worst readable runtime decides; an unreadable runtime can only add uncertainty.
  const worst =
    known.find((check) => check.status === 'red') ??
    known.find((check) => check.status === 'yellow');
  if (worst) return { ...base, ...worst, detail: `${worst.detail} (${where})`, hint: entry.hint };
  if (unknown.length > 0) {
    return {
      ...base,
      status: 'yellow',
      detail: `unknown: the ${unknown.join(' and ')} environment is not readable here${known.length > 0 ? `; set for ${runtimes.filter((r) => !unknown.includes(r)).join(', ')}` : ''} (${where})`,
      hint: entry.hint,
    };
  }
  return { ...base, status: 'green', detail: `${entry.name} set (${where})` };
}

interface EnvGrade {
  status: ReadinessStatus;
  detail: string;
  fix?: string;
}

function envValueCheck(
  entry: RequiredEnv,
  value: string | undefined,
  candidates: string[],
  probe: RequiresProbe,
  projectDir: string,
): EnvGrade {
  if (value) {
    // Path-valued variables (those with detect candidates) must point at something.
    if (
      candidates.length > 0 &&
      !probe.exists(expandRequiresPath(value, probe.homeDir, projectDir))
    ) {
      return { status: 'red', detail: `${entry.name}=${value} does not exist` };
    }
    return { status: 'green', detail: `${entry.name} set` };
  }
  const detected = candidates.find((candidate) => probe.exists(candidate));
  if (detected) {
    return {
      status: 'yellow',
      detail: `${entry.name} unset; detected ${detected}`,
      fix: `export ${entry.name}=${shellQuote(detected)}`,
    };
  }
  const required = entry.required !== false;
  return {
    status: required ? 'red' : 'yellow',
    detail: `${entry.name} unset${candidates.length > 0 ? `; none of ${candidates.join(', ')} exist` : ''}${required ? '' : ' (optional)'}`,
  };
}

function fileCheck(
  project: string,
  entry: RequiredFile,
  probe: RequiresProbe,
  projectDir: string,
): ReadinessCheck {
  const base = { id: `${project}:file:${entry.path}`, kind: 'file' as const, name: entry.path };
  const target = expandRequiresPath(entry.path, probe.homeDir, projectDir);
  if (probe.exists(target)) return { ...base, status: 'green', detail: `${target} present` };
  const sample = entry.sample ? expandRequiresPath(entry.sample, probe.homeDir, projectDir) : null;
  if (sample && probe.exists(sample)) {
    const copy = `cp -n ${shellQuote(sample)} ${shellQuote(target)}`;
    return {
      ...base,
      status: 'yellow',
      detail: `${target} missing; sample ${sample} available`,
      fix: entry.secret ? `${copy} && chmod 600 ${shellQuote(target)}` : copy,
      hint: entry.hint,
    };
  }
  return {
    ...base,
    status: 'red',
    detail: `${target} missing${sample ? ` and sample ${sample} not found` : ''}`,
    hint: entry.hint,
  };
}

/** Evaluate one project's requires against the probe. */
export async function evaluateProjectRequires(
  project: string,
  projectDir: string,
  requires: ProjectRequires,
  probe: RequiresProbe,
): Promise<ProjectReadiness> {
  const checks = [
    ...(await Promise.all((requires.tools ?? []).map((tool) => toolCheck(project, tool, probe)))),
    ...(requires.env ?? []).map((entry) => envCheck(project, entry, probe, projectDir)),
    ...(requires.files ?? []).map((entry) => fileCheck(project, entry, probe, projectDir)),
  ];
  return { project, status: worstStatus(checks.map((check) => check.status)), checks };
}

async function readProjectRequires(
  projectDir: string,
): Promise<{ requires: ProjectRequires | null; errors: string[] }> {
  const config = await readJsonFile(path.join(projectDir, 'project.json'));
  if (!isRecord(config)) return { requires: null, errors: ['project.json must be an object'] };
  return parseProjectRequires(config.requires);
}

/**
 * Readiness of every project under `projectsDir` that declares `requires`.
 * Cost: one project.json read per project plus one version command per declared tool.
 */
export async function evaluateProjectsReadiness(
  projectsDir: string,
  probe: RequiresProbe,
  only?: readonly string[],
): Promise<ReadinessReport> {
  const names = existsSync(projectsDir)
    ? readdirSync(projectsDir, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isDirectory() && existsSync(path.join(projectsDir, entry.name, 'project.json')),
        )
        .map((entry) => entry.name)
        .filter((name) => !only || only.includes(name))
        .sort()
    : [];
  return evaluateProjectDirsReadiness(
    projectsDir,
    names.map((name) => ({ name, dir: path.join(projectsDir, name) })),
    probe,
  );
}

export interface ReadinessProject {
  name: string;
  /** Directory holding the project's effective project.json (a pack root for source-bound packs). */
  dir: string;
  /** Why the project's effective directory could not be resolved; reported red. */
  error?: string;
}

async function evaluateSelectionEntry(
  { name, dir, error }: ReadinessProject,
  probe: RequiresProbe,
): Promise<ProjectReadiness | null> {
  let parsed: { requires: ProjectRequires | null; errors: string[] };
  try {
    parsed = error ? { requires: null, errors: [error] } : await readProjectRequires(dir);
  } catch (err) {
    // An unreadable project.json is a readiness finding for that project, not a failed report.
    parsed = { requires: null, errors: [err instanceof Error ? err.message : String(err)] };
  }
  if (parsed.errors.length === 0) {
    return parsed.requires ? evaluateProjectRequires(name, dir, parsed.requires, probe) : null;
  }
  const check: ReadinessCheck = {
    id: `${name}:requires`,
    kind: 'requires',
    name: 'requires',
    status: 'red',
    detail: parsed.errors.join('; '),
    hint: `fix ${path.join(dir, 'project.json')} against schemas/project.schema.json`,
  };
  return { project: name, status: 'red', checks: [check] };
}

/** Readiness of an explicit project selection, e.g. the gateway's source-aware project list. */
export async function evaluateProjectDirsReadiness(
  projectsDir: string,
  selection: readonly ReadinessProject[],
  probe: RequiresProbe,
): Promise<ReadinessReport> {
  const cached = memoizeRequiresToolProbe(probe);
  const evaluated = await Promise.all(selection.map((p) => evaluateSelectionEntry(p, cached)));
  const projects = evaluated.filter((entry): entry is ProjectReadiness => entry !== null);
  const checks = projects.flatMap((project) => project.checks);
  return {
    status: worstStatus(projects.map((project) => project.status)),
    projectsDir,
    projects,
    summary: {
      green: checks.filter((check) => check.status === 'green').length,
      yellow: checks.filter((check) => check.status === 'yellow').length,
      red: checks.filter((check) => check.status === 'red').length,
    },
  };
}

export interface ScaffoldResult {
  created: string[];
  existing: string[];
}

/**
 * Publish `content` at `target` only if nothing is there. The complete file is written with its
 * final mode under a private temporary name in the same directory, then hard-linked into place:
 * link fails with EEXIST instead of replacing, so an interruption leaves either nothing or the
 * finished file. Returns false when `target` already existed.
 */
function publishExclusive(target: string, content: Buffer, mode: number): boolean {
  const temporary = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${randomUUID()}.tmp`,
  );
  writeFileSync(temporary, content, { flag: 'wx', mode });
  try {
    linkSync(temporary, target);
    return true;
  } catch (error) {
    // Another writer published first; its file wins and ours is discarded below.
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    unlinkSync(temporary);
  }
}

/** Copy each missing required file from its sample. Existing files are never overwritten. */
export function scaffoldRequiredFiles(
  projectDir: string,
  requires: ProjectRequires,
  homeDir = homedir(),
): ScaffoldResult {
  const result: ScaffoldResult = { created: [], existing: [] };
  for (const entry of requires.files ?? []) {
    if (!entry.sample) continue;
    const target = expandRequiresPath(entry.path, homeDir, projectDir);
    const sample = expandRequiresPath(entry.sample, homeDir, projectDir);
    if (existsSync(target)) {
      result.existing.push(target);
      continue;
    }
    if (!existsSync(sample)) continue;
    mkdirSync(path.dirname(target), { recursive: true });
    const mode = entry.secret ? 0o600 : statSync(sample).mode & 0o777;
    if (publishExclusive(target, readFileSync(sample), mode)) result.created.push(target);
    else result.existing.push(target);
  }
  return result;
}

/**
 * Probe backed by this machine: PATH lookups, the filesystem and the given environments.
 * The CLI passes its shell for both runtimes it launches (`farmslot up`); the gateway passes
 * only its own process environment, leaving node-scoped variables unknown.
 */
export function nodeRequiresProbe(
  env: NodeJS.ProcessEnv = process.env,
  scopes: RequiresProbe['env'] = { gateway: env, node: env },
  envSource = 'this shell',
  homeDir = homedir(),
  timeoutMs = 5_000,
): RequiresProbe {
  return {
    env: scopes,
    envSource,
    homeDir,
    exists: existsSync,
    toolVersion: (command, args) =>
      new Promise((resolve) => {
        execFile(
          command,
          args,
          { env, timeout: timeoutMs, encoding: 'utf8' },
          (error, stdout, stderr) => {
            const output = `${stdout ?? ''}\n${stderr ?? ''}`;
            if (!error) return resolve({ status: 'ok', output });
            // ENOENT is the "not installed" answer; any other failure proves only that it ran.
            const failure = error as NodeJS.ErrnoException & { signal?: string | null };
            if (failure.code === 'ENOENT') return resolve({ status: 'missing', output });
            resolve({
              status: 'failed',
              output,
              failure: failure.signal
                ? `signal ${failure.signal}`
                : typeof failure.code === 'number'
                  ? `exit ${failure.code}`
                  : String(failure.code ?? failure.message),
            });
          },
        );
      }),
  };
}
