#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { discoverProductionRoots } from '../../apps/command-center/scripts/check-type-escape-ratchet.mjs';

import { isMainModule } from './lib/step-timing.mjs';

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const commandCenterRequire = createRequire(
  path.join(DEFAULT_REPO_ROOT, 'apps/command-center/package.json'),
);
const ts = commandCenterRequire('typescript');

export const BASELINE_VERSION = 1;
export const DEFAULT_BASELINE_RELATIVE_PATH = 'scripts/quality/swallowed-exceptions-baseline.json';

const IGNORED_SEGMENTS = new Set(['node_modules', 'dist', 'coverage', 'generated', 'build']);
const IGNORED_RELATIVE_PREFIXES = ['apps/command-center/ui/src/dev/'];
const SOURCE_EXT_PATTERN = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const IGNORED_FILE_PATTERN = /(?:^|\/)[^/]+\.(?:(?:test|spec)\.[cm]?[jt]sx?|d\.[cm]?ts)$/;

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function scriptKindFor(file) {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (file.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (file.endsWith('.js') || file.endsWith('.mjs') || file.endsWith('.cjs')) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

export { discoverProductionRoots };

function isIgnoredRelativePath(rel) {
  return IGNORED_RELATIVE_PREFIXES.some((prefix) => rel.startsWith(prefix));
}

export function walkProductionFiles(dir, repoRoot = DEFAULT_REPO_ROOT) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(repoRoot, full).split(path.sep).join('/');
    if (entry.isDirectory()) {
      if (IGNORED_SEGMENTS.has(entry.name) || isIgnoredRelativePath(`${rel}/`)) continue;
      out.push(...walkProductionFiles(full, repoRoot));
      continue;
    }
    if (!entry.isFile() || !SOURCE_EXT_PATTERN.test(entry.name)) continue;
    if (isIgnoredRelativePath(rel) || IGNORED_FILE_PATTERN.test(rel)) continue;
    out.push(rel);
  }
  return out;
}

function unwrap(node) {
  let current = node;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isSatisfiesExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

function isSwallowedReturnValue(node) {
  if (!node) return true;
  if (node.kind === ts.SyntaxKind.NullKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return true;
  if (ts.isIdentifier(node) && node.text === 'undefined') return true;
  if (ts.isVoidExpression(node)) return true;
  return false;
}

const QUICK_CANDIDATE_PATTERN =
  /(?:\??\.\s*catch\s*\(|\bcatch\s*(?:\([^)]*\))?\s*\{\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/|\s)*\})/;

export function scanSourceForSwallowedExceptions(file, source) {
  if (!QUICK_CANDIDATE_PATTERN.test(source)) return [];
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    false,
    scriptKindFor(file),
  );
  const findings = [];

  function lineOf(node) {
    return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  }

  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'catch' &&
      node.arguments.length >= 1
    ) {
      const handler = unwrap(node.arguments[0]);
      if (handler && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler))) {
        if (ts.isBlock(handler.body)) {
          if (handler.body.statements.length === 0) {
            findings.push({ file, kind: 'bare-catch-empty', line: lineOf(node) });
          } else if (
            handler.body.statements.length === 1 &&
            ts.isReturnStatement(handler.body.statements[0]) &&
            isSwallowedReturnValue(unwrap(handler.body.statements[0].expression))
          ) {
            findings.push({ file, kind: 'bare-catch-noop', line: lineOf(node) });
          }
        } else if (isSwallowedReturnValue(unwrap(handler.body))) {
          findings.push({ file, kind: 'bare-catch-noop', line: lineOf(node) });
        }
      }
    } else if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      findings.push({ file, kind: 'empty-catch-block', line: lineOf(node) });
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return findings;
}

export function scanRepository(repoRoot = DEFAULT_REPO_ROOT) {
  const roots = discoverProductionRoots(repoRoot);
  const files = roots
    .flatMap((root) => walkProductionFiles(path.join(repoRoot, root), repoRoot))
    .sort(compareStrings);
  const findings = [];
  for (const file of files) {
    const source = readFileSync(path.join(repoRoot, file), 'utf8');
    findings.push(...scanSourceForSwallowedExceptions(file, source));
  }
  return { roots, files, findings };
}

export function summarizeFindings(findings) {
  const grouped = new Map();
  for (const finding of findings) {
    const key = `${finding.file}:${finding.kind}`;
    const bucket = grouped.get(key) ?? { key, file: finding.file, kind: finding.kind, lines: [] };
    bucket.lines.push(finding.line);
    grouped.set(key, bucket);
  }
  return [...grouped.values()]
    .map((entry) => ({ ...entry, count: entry.lines.length }))
    .sort((a, b) => compareStrings(a.key, b.key));
}

export function buildBaselineObject(summary) {
  const entries = {};
  for (const item of [...summary].sort((a, b) => compareStrings(a.key, b.key))) {
    entries[item.key] = item.count;
  }
  return {
    version: BASELINE_VERSION,
    entries,
  };
}

export function parseBaseline(raw, baselinePath) {
  const parsed = JSON.parse(raw);
  if (
    parsed?.version !== BASELINE_VERSION ||
    typeof parsed.entries !== 'object' ||
    !parsed.entries
  ) {
    throw new Error(
      `Unsupported swallowed-exceptions baseline schema at ${baselinePath}; expected version ${BASELINE_VERSION}.`,
    );
  }
  const map = new Map();
  for (const [key, count] of Object.entries(parsed.entries)) {
    if (typeof count !== 'number' || !Number.isInteger(count) || count <= 0) {
      throw new Error(`Invalid baseline count for ${key} in ${baselinePath}`);
    }
    map.set(key, count);
  }
  return map;
}

export function evaluateFindings(summary, baselineMap) {
  const currentMap = new Map(summary.map((entry) => [entry.key, entry]));
  const additions = [];
  const shrunk = [];
  const stale = [];

  for (const entry of summary) {
    const allowed = baselineMap.get(entry.key) ?? 0;
    if (entry.count > allowed) {
      additions.push({ ...entry, allowed, delta: entry.count - allowed });
    } else if (entry.count < allowed) {
      shrunk.push({ ...entry, allowed, saved: allowed - entry.count });
    }
  }

  for (const [key, allowed] of baselineMap.entries()) {
    if (!currentMap.has(key)) {
      stale.push({ key, allowed });
    }
  }

  additions.sort((a, b) => compareStrings(a.key, b.key));
  shrunk.sort((a, b) => compareStrings(a.key, b.key));
  stale.sort((a, b) => compareStrings(a.key, b.key));

  return { additions, shrunk, stale };
}

function stringArg(argv, name) {
  const idx = argv.indexOf(`--${name}`);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

export function runCli(argv = process.argv.slice(2)) {
  const repoRoot = path.resolve(stringArg(argv, 'root') ?? DEFAULT_REPO_ROOT);
  const baselinePath = path.resolve(
    repoRoot,
    stringArg(argv, 'baseline') ?? DEFAULT_BASELINE_RELATIVE_PATH,
  );
  const baselineRel = path.relative(repoRoot, baselinePath).split(path.sep).join('/');
  const updateBaseline = argv.includes('--update-baseline');
  const writeBaseline = argv.includes('--write-baseline');
  const strictStale = argv.includes('--strict-stale');

  const { roots, findings } = scanRepository(repoRoot);
  const summary = summarizeFindings(findings);
  const total = findings.length;

  if (updateBaseline || writeBaseline) {
    const serialized = `${JSON.stringify(buildBaselineObject(summary), null, 2)}\n`;
    if (updateBaseline) {
      writeFileSync(baselinePath, serialized, 'utf8');
      console.log(
        `[swallowed-exceptions] Updated ${baselineRel} (${total} existing occurrence(s) across ${summary.length} file/kind entries).`,
      );
    } else {
      process.stdout.write(serialized);
    }
    return 0;
  }

  if (!existsSync(baselinePath)) {
    console.error(
      `[swallowed-exceptions] Missing baseline at ${baselineRel}. ` +
        'Generate it with: node scripts/quality/check-swallowed-exceptions.mjs --update-baseline',
    );
    return 1;
  }

  const baselineMap = parseBaseline(readFileSync(baselinePath, 'utf8'), baselineRel);
  const { additions, shrunk, stale } = evaluateFindings(summary, baselineMap);

  if (additions.length > 0) {
    console.error(
      `[swallowed-exceptions] New swallowed exception(s) detected (${additions.length} file/kind regression(s)).`,
    );
    for (const item of additions.slice(0, 100)) {
      const lineList = item.lines.map((line) => `L${line}`).join(', ');
      console.error(
        `  ${item.key}: count ${item.count} > baseline ${item.allowed} (+${item.delta}) [${lineList}]`,
      );
    }
    if (additions.length > 100) {
      console.error(`  ...and ${additions.length - 100} more.`);
    }
    console.error(
      '[swallowed-exceptions] Action: log, surface, or propagate errors instead of adding bare .catch(() => {}) / empty catch {} blocks.',
    );
    return 1;
  }

  const staleCount = stale.length + shrunk.length;
  if (staleCount > 0) {
    console.warn(
      `[swallowed-exceptions] Ratchet notice: ${stale.length} stale and ${shrunk.length} shrunk baseline entr${staleCount === 1 ? 'y' : 'ies'} can be tightened with: node scripts/quality/check-swallowed-exceptions.mjs --update-baseline`,
    );
    for (const item of stale.slice(0, 20)) {
      console.warn(`  stale:  ${item.key} (was ${item.allowed})`);
    }
    for (const item of shrunk.slice(0, 20)) {
      console.warn(`  shrunk: ${item.key} (${item.allowed} -> ${item.count})`);
    }
    if (strictStale) return 1;
  }

  console.log(
    `[swallowed-exceptions] Ratchet passed (${total} frozen legacy occurrence(s) across ${roots.length} workspace roots, 0 new).`,
  );
  return 0;
}

if (isMainModule(import.meta.url)) {
  process.exit(runCli());
}
