#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { isMainModule } from './lib/step-timing.mjs';

export const DEFAULT_CODE_THRESHOLD = 500;
export const DEFAULT_OTHER_THRESHOLD = 1000;
export const DEFAULT_LIMIT = 40;
export const BASELINE_VERSION = 1;
export const DEFAULT_BASELINE_RELATIVE_PATH = 'scripts/quality/large-files-baseline.json';

export const CODE_EXTENSIONS = new Set(['.cjs', '.cts', '.js', '.mjs', '.mts', '.ts', '.tsx']);
export const OTHER_EXTENSIONS = new Set(['.css', '.json', '.md', '.yaml', '.yml']);

const IGNORED_PATH_PARTS = new Set([
  '.git',
  '.omc',
  '.omx',
  '.worktrees',
  '.yarn',
  'build',
  'coverage',
  'dist',
  'generated',
  'node_modules',
]);
const IGNORED_SUFFIXES = ['.d.cts', '.d.mts', '.d.ts', '.generated.md', '.lock'];
const TEST_FILE_PATTERN = /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/;
const IGNORED_QUALITY_BASELINES = new Set([
  DEFAULT_BASELINE_RELATIVE_PATH,
  'scripts/quality/function-complexity-baseline.json',
  'scripts/quality/eslint-baseline.json',
  'apps/command-center/scripts/type-escape-baseline.json',
  // Auto-generated from CLI command registrations (recipe-reference.ts) and verified by recipe-reference.test.ts.
  'docs/reference/recipe-cli.md',
  'apps/docs/docs/reference/recipe-cli.md',
]);

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function extensionOf(file) {
  const slash = file.lastIndexOf('/');
  const dot = file.lastIndexOf('.');
  return dot > slash ? file.slice(dot) : '';
}

export function classifyFile(
  file,
  {
    codeThreshold = DEFAULT_CODE_THRESHOLD,
    otherThreshold = DEFAULT_OTHER_THRESHOLD,
    ignoredFiles = new Set([DEFAULT_BASELINE_RELATIVE_PATH]),
  } = {},
) {
  if (ignoredFiles.has(file) || IGNORED_QUALITY_BASELINES.has(file)) return null;
  // Changelogs only grow, and every release cut would otherwise edit the baseline.
  if (file === 'CHANGELOG.md' || file.endsWith('/CHANGELOG.md')) return null;
  if (IGNORED_SUFFIXES.some((suffix) => file.endsWith(suffix))) return null;
  if (file.split('/').some((part) => IGNORED_PATH_PARTS.has(part))) return null;

  const ext = extensionOf(file);
  if (CODE_EXTENSIONS.has(ext)) {
    if (TEST_FILE_PATTERN.test(file)) return null;
    return { kind: 'code', threshold: codeThreshold };
  }
  if (OTHER_EXTENSIONS.has(ext)) {
    return { kind: 'other', threshold: otherThreshold };
  }
  return null;
}

export function countLines(contents) {
  if (contents.length === 0) return 0;
  return contents.split('\n').length - (contents.endsWith('\n') ? 1 : 0);
}

export function listRepositoryFiles(repoRoot) {
  const result = spawnSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 1024 * 1024 * 50,
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr?.trim() || `git ls-files exited with status ${result.status}`);
  }
  return [...new Set(result.stdout.split('\0').filter(Boolean))].sort(compareStrings);
}

export function scanLargeFiles(repoRoot, options = {}) {
  const files = options.files ?? listRepositoryFiles(repoRoot);
  const ignoredFiles = new Set([
    DEFAULT_BASELINE_RELATIVE_PATH,
    ...(options.ignoredFiles ? [...options.ignoredFiles] : []),
  ]);
  const oversized = [];

  for (const file of files) {
    const classification = classifyFile(file, { ...options, ignoredFiles });
    if (!classification) continue;
    const fullPath = path.join(repoRoot, file);
    if (!lstatSync(fullPath, { throwIfNoEntry: false })?.isFile()) continue;
    const lines = countLines(readFileSync(fullPath, 'utf8'));
    if (lines > classification.threshold) {
      oversized.push({
        file,
        lines,
        kind: classification.kind,
        threshold: classification.threshold,
      });
    }
  }

  return oversized.sort((a, b) => compareStrings(a.file, b.file));
}

export function buildBaselineObject(
  oversized,
  { codeThreshold = DEFAULT_CODE_THRESHOLD, otherThreshold = DEFAULT_OTHER_THRESHOLD } = {},
) {
  const files = {};
  for (const entry of [...oversized].sort((a, b) => compareStrings(a.file, b.file))) {
    files[entry.file] = entry.lines;
  }
  return {
    version: BASELINE_VERSION,
    thresholds: {
      code: codeThreshold,
      other: otherThreshold,
    },
    files,
  };
}

export function serializeBaseline(baselineObject) {
  return `${JSON.stringify(baselineObject, null, 2)}\n`;
}

export function parseBaseline(raw, baselinePath) {
  const parsed = JSON.parse(raw);
  if (parsed?.version !== BASELINE_VERSION || typeof parsed.files !== 'object' || !parsed.files) {
    throw new Error(
      `Unsupported large-files baseline schema at ${baselinePath}; expected version ${BASELINE_VERSION}. ` +
        'Regenerate with: node scripts/quality/check-large-files.mjs --update-baseline',
    );
  }
  const map = new Map();
  for (const [file, count] of Object.entries(parsed.files)) {
    if (typeof count !== 'number' || !Number.isInteger(count) || count <= 0) {
      throw new Error(`Invalid baseline line count for ${file} in ${baselinePath}`);
    }
    map.set(file, count);
  }
  return map;
}

function parseBaselineThresholds(raw) {
  const parsed = JSON.parse(raw);
  return parsed?.thresholds && typeof parsed.thresholds === 'object' ? parsed.thresholds : null;
}

export function evaluateLargeFiles(oversized, baselineMap) {
  const currentByFile = new Map(oversized.map((entry) => [entry.file, entry]));
  const newViolations = [];
  const grownViolations = [];
  const shrunkEntries = [];
  const staleEntries = [];

  for (const entry of oversized) {
    const allowed = baselineMap.get(entry.file);
    if (allowed === undefined) {
      newViolations.push({ ...entry, over: entry.lines - entry.threshold });
    } else if (entry.lines > allowed) {
      grownViolations.push({ ...entry, baseline: allowed, delta: entry.lines - allowed });
    } else if (entry.lines < allowed) {
      shrunkEntries.push({ ...entry, baseline: allowed, saved: allowed - entry.lines });
    }
  }

  for (const [file, baseline] of baselineMap.entries()) {
    if (!currentByFile.has(file)) {
      staleEntries.push({ file, baseline });
    }
  }

  newViolations.sort((a, b) => b.lines - a.lines || compareStrings(a.file, b.file));
  grownViolations.sort((a, b) => b.delta - a.delta || compareStrings(a.file, b.file));
  shrunkEntries.sort((a, b) => compareStrings(a.file, b.file));
  staleEntries.sort((a, b) => compareStrings(a.file, b.file));

  return {
    newViolations,
    grownViolations,
    shrunkEntries,
    staleEntries,
    violationsCount: newViolations.length + grownViolations.length,
  };
}

function numberArg(argv, name, fallback) {
  const flagIndex = argv.indexOf(`--${name}`);
  const envKey = `LARGE_FILE_${name.replace(/-/g, '_').toUpperCase()}`;
  const raw = flagIndex >= 0 ? argv[flagIndex + 1] : process.env[envKey];
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function stringArg(argv, name) {
  const flagIndex = argv.indexOf(`--${name}`);
  return flagIndex >= 0 ? argv[flagIndex + 1] : undefined;
}

export function runCli(argv = process.argv.slice(2)) {
  const defaultRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const repoRoot = path.resolve(stringArg(argv, 'root') ?? defaultRepoRoot);
  const baselinePath = path.resolve(
    repoRoot,
    stringArg(argv, 'baseline') ?? DEFAULT_BASELINE_RELATIVE_PATH,
  );
  const baselineRel = path.relative(repoRoot, baselinePath).split(path.sep).join('/');
  const codeThreshold = numberArg(argv, 'code-threshold', DEFAULT_CODE_THRESHOLD);
  const legacyThreshold =
    argv.includes('--threshold') || process.env.LARGE_FILE_THRESHOLD
      ? numberArg(argv, 'threshold', DEFAULT_OTHER_THRESHOLD)
      : undefined;
  const otherThreshold = numberArg(
    argv,
    'other-threshold',
    legacyThreshold ?? DEFAULT_OTHER_THRESHOLD,
  );
  const limit = numberArg(argv, 'limit', DEFAULT_LIMIT);
  const updateBaseline = argv.includes('--update-baseline');
  const writeBaseline = argv.includes('--write-baseline');
  const strictStale = argv.includes('--strict-stale');

  const oversized = scanLargeFiles(repoRoot, {
    codeThreshold,
    otherThreshold,
    ignoredFiles: new Set([DEFAULT_BASELINE_RELATIVE_PATH, baselineRel]),
  });

  if (updateBaseline || writeBaseline) {
    const serialized = serializeBaseline(
      buildBaselineObject(oversized, { codeThreshold, otherThreshold }),
    );
    if (updateBaseline) {
      writeFileSync(baselinePath, serialized, 'utf8');
      console.log(
        `[large-files] Updated ${baselineRel} (${oversized.length} frozen file(s); caps: code=${codeThreshold} LOC, other=${otherThreshold} LOC).`,
      );
    } else {
      process.stdout.write(serialized);
    }
    return 0;
  }

  if (!existsSync(baselinePath)) {
    console.error(
      `[large-files] Missing baseline at ${baselineRel}. ` +
        'Generate it with: node scripts/quality/check-large-files.mjs --update-baseline',
    );
    return 1;
  }

  const rawBaseline = readFileSync(baselinePath, 'utf8');
  const baselineMap = parseBaseline(rawBaseline, baselineRel);
  const recordedThresholds = parseBaselineThresholds(rawBaseline);
  if (
    recordedThresholds &&
    ((typeof recordedThresholds.code === 'number' && recordedThresholds.code !== codeThreshold) ||
      (typeof recordedThresholds.other === 'number' && recordedThresholds.other !== otherThreshold))
  ) {
    console.warn(
      `[large-files] Threshold override active (running code=${codeThreshold}, other=${otherThreshold}; ` +
        `baseline recorded code=${recordedThresholds.code}, other=${recordedThresholds.other}).`,
    );
  }
  const report = evaluateLargeFiles(oversized, baselineMap);

  if (report.violationsCount > 0) {
    console.error(
      `[large-files] Blocking file-size ratchet failed (${report.newViolations.length} new oversized file(s), ${report.grownViolations.length} frozen file(s) grew).`,
    );
    for (const item of report.newViolations.slice(0, limit)) {
      console.error(
        `  NEW  ${item.file}: ${item.lines} LOC (${item.kind} cap ${item.threshold} LOC, +${item.over} over)`,
      );
    }
    if (report.newViolations.length > limit) {
      console.error(`  ...and ${report.newViolations.length - limit} more new oversized file(s).`);
    }
    for (const item of report.grownViolations.slice(0, limit)) {
      console.error(
        `  GREW ${item.file}: ${item.lines} LOC (frozen baseline ${item.baseline} LOC, +${item.delta} line(s))`,
      );
    }
    if (report.grownViolations.length > limit) {
      console.error(`  ...and ${report.grownViolations.length - limit} more grown file(s).`);
    }
    console.error(
      '[large-files] Action: decompose new or touched logic into focused helper modules/hooks/components ' +
        `(production code cap: <=${codeThreshold} LOC, docs/data cap: <=${otherThreshold} LOC) instead of bumping the baseline.`,
    );
    return 1;
  }

  const staleCount = report.staleEntries.length + report.shrunkEntries.length;
  if (staleCount > 0) {
    console.warn(
      `[large-files] Ratchet notice: ${report.staleEntries.length} stale and ${report.shrunkEntries.length} shrunk baseline entr${staleCount === 1 ? 'y' : 'ies'} can be tightened with: node scripts/quality/check-large-files.mjs --update-baseline`,
    );
    for (const item of report.staleEntries.slice(0, 20)) {
      console.warn(`  stale:  ${item.file} (was ${item.baseline} LOC)`);
    }
    for (const item of report.shrunkEntries.slice(0, 20)) {
      console.warn(
        `  shrunk: ${item.file} (${item.baseline} -> ${item.lines} LOC, -${item.saved} line(s))`,
      );
    }
    if (strictStale) return 1;
  }

  console.log(
    `[large-files] Ratchet passed (${oversized.length} frozen legacy file(s), 0 new or grown; caps: code<=${codeThreshold} LOC, other<=${otherThreshold} LOC).`,
  );
  return 0;
}

if (isMainModule(import.meta.url)) {
  process.exit(runCli());
}
