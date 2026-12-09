#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path, { dirname } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const scriptDir = dirname(scriptPath);
const commandCenterRoot = dirname(scriptDir);
const defaultRepoRoot = path.resolve(commandCenterRoot, '../..');
const defaultBaselinePath = path.join(commandCenterRoot, 'scripts/type-escape-baseline.json');

const ignoredSegments = new Set(['node_modules', 'dist', 'coverage', 'generated']);
const declarationSuffixes = ['.d.ts', '.d.mts', '.d.cts'];
const testSuffixes = [
  '.test.ts',
  '.test.tsx',
  '.test.mts',
  '.test.cts',
  '.spec.ts',
  '.spec.tsx',
  '.spec.mts',
  '.spec.cts',
];
export const ignoredRelativePrefixes = ['apps/command-center/ui/src/dev/'];

// Known limitation: these dependency-free regexes scan raw source, so strings/comments
// that contain type-looking text can match. CODE_QUALITY.md documents how to handle
// false positives without weakening the production-code guard.
const escapePatterns = [
  { kind: 'as-any', pattern: /\bas\s+any\b/g },
  { kind: 'as-unknown', pattern: /\bas\s+unknown\b/g },
  { kind: 'type-any', pattern: /:\s*any\b/g },
  { kind: 'generic-any', pattern: /[<,]\s*any\s*(?=[>,])/g },
  { kind: 'generic-bound-any', pattern: /\b(?:extends|=)\s*any\b/g },
];

// Test suites still allow narrow helper types, but chained `as unknown as` (and parenthesized
// `(x as unknown) as T`) casts launder incompatible shapes past the compiler.
const testEscapePatterns = [{ kind: 'as-unknown-as', pattern: /\bas\s+unknown(?:\s*\))*\s+as\b/g }];

/** Strip line/block comments outside quoted strings so comments mentioning `as unknown as` do not trigger. */
export function stripCommentsPreservingStrings(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < source.length) {
        const c = source[i];
        out += c;
        if (c === '\\' && i + 1 < source.length) {
          out += source[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function discoverProductionRoots(repoRoot = defaultRepoRoot) {
  const roots = new Set();
  for (const group of ['packages', 'services', 'apps']) {
    const groupDir = path.join(repoRoot, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const srcRel = `${group}/${entry.name}/src`;
      if (existsSync(path.join(repoRoot, srcRel))) {
        roots.add(srcRel);
      }
    }
  }
  const commandCenterUiSrc = 'apps/command-center/ui/src';
  if (existsSync(path.join(repoRoot, commandCenterUiSrc))) {
    roots.add(commandCenterUiSrc);
  }
  return [...roots].sort(compareStrings);
}

export function discoverTestRoots(repoRoot = defaultRepoRoot) {
  const roots = new Set();
  for (const group of ['packages', 'services', 'apps']) {
    const groupDir = path.join(repoRoot, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const testRel = `${group}/${entry.name}/test`;
      if (existsSync(path.join(repoRoot, testRel))) {
        roots.add(testRel);
      }
    }
  }
  return [...roots].sort(compareStrings);
}

export function isIgnoredFile(rel) {
  return ignoredRelativePrefixes.some((prefix) => rel.startsWith(prefix));
}

export function isTestSource(entryName) {
  return testSuffixes.some((suffix) => entryName.endsWith(suffix));
}

function isDeclarationSource(entryName) {
  return declarationSuffixes.some((suffix) => entryName.endsWith(suffix));
}

function isTypeScriptSource(entryName) {
  return (
    entryName.endsWith('.ts') ||
    entryName.endsWith('.tsx') ||
    entryName.endsWith('.mts') ||
    entryName.endsWith('.cts')
  );
}

function walkTypeScriptFiles(dir, repoRoot, { includeProduction, includeTests }) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(repoRoot, full).split(path.sep).join('/');
    if (entry.isDirectory()) {
      if (ignoredSegments.has(entry.name) || isIgnoredFile(`${rel}/`)) continue;
      out.push(...walkTypeScriptFiles(full, repoRoot, { includeProduction, includeTests }));
      continue;
    }
    if (!entry.isFile() || !isTypeScriptSource(entry.name)) continue;
    if (isIgnoredFile(rel) || isDeclarationSource(entry.name)) continue;
    const isTest = isTestSource(entry.name);
    if (isTest ? includeTests : includeProduction) {
      out.push(rel);
    }
  }
  return out;
}

export function walkProductionFiles(dir, repoRoot = defaultRepoRoot) {
  return walkTypeScriptFiles(dir, repoRoot, { includeProduction: true, includeTests: false });
}

export function walkTestFiles(dir, repoRoot = defaultRepoRoot) {
  return walkTypeScriptFiles(dir, repoRoot, { includeProduction: false, includeTests: true });
}

export function scanFile(file, repoRoot = defaultRepoRoot) {
  const rawSource = readFileSync(path.join(repoRoot, file), 'utf8');
  const isTest = isTestSource(file);
  const source = isTest ? stripCommentsPreservingStrings(rawSource) : rawSource;
  const patterns = isTest ? testEscapePatterns : escapePatterns;
  const findings = [];
  for (const { kind, pattern } of patterns) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
      findings.push({
        file,
        kind,
        text: kind === 'as-unknown-as' ? 'as unknown as' : match[0].replace(/\s+/g, ' '),
      });
    }
  }
  return findings;
}

function findingKey(finding) {
  return `${finding.file}:${finding.kind}:${finding.text}`;
}

export function summarize(findings) {
  const counts = new Map();
  for (const finding of findings) {
    const key = findingKey(finding);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => compareStrings(a.key, b.key));
}

function stringArg(argv, name) {
  const idx = argv.indexOf(`--${name}`);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

export function runCli(argv = process.argv.slice(2)) {
  const repoRoot = path.resolve(stringArg(argv, 'root') ?? defaultRepoRoot);
  const baselinePath = path.resolve(repoRoot, stringArg(argv, 'baseline') ?? defaultBaselinePath);
  const productionRoots = discoverProductionRoots(repoRoot);
  const testRoots = discoverTestRoots(repoRoot);
  const files = new Set([
    ...productionRoots.flatMap((root) =>
      walkTypeScriptFiles(path.join(repoRoot, root), repoRoot, {
        includeProduction: true,
        includeTests: true,
      }),
    ),
    ...testRoots.flatMap((root) => walkTestFiles(path.join(repoRoot, root), repoRoot)),
  ]);
  const findings = [...files].sort(compareStrings).flatMap((file) => scanFile(file, repoRoot));

  if (argv.includes('--write-baseline')) {
    process.stdout.write(
      `${JSON.stringify({ version: 2, baseline: summarize(findings) }, null, 2)}\n`,
    );
    return 0;
  }

  if (!existsSync(baselinePath)) {
    console.error(
      `Missing type escape baseline at ${baselinePath}. Run: node scripts/check-type-escape-ratchet.mjs --write-baseline > scripts/type-escape-baseline.json (writes the current v2 schema).`,
    );
    return 1;
  }

  const parsed = JSON.parse(readFileSync(baselinePath, 'utf8'));
  if (parsed.version !== 2) {
    console.error(
      `Unsupported type escape baseline version ${parsed.version}; this checker expects v2. Regenerate with: node scripts/check-type-escape-ratchet.mjs --write-baseline > scripts/type-escape-baseline.json (writes the current v2 schema).`,
    );
    return 1;
  }

  const baseline = new Map((parsed.baseline ?? []).map((entry) => [entry.key, entry.count]));
  const current = summarize(findings);
  const additions = current
    .map((entry) => ({ ...entry, allowed: baseline.get(entry.key) ?? 0 }))
    .filter((entry) => entry.count > entry.allowed);
  const stale = [...baseline.keys()].filter((key) => !current.some((entry) => entry.key === key));

  if (additions.length > 0) {
    console.error(
      'New type escape(s) detected (production any/as unknown or test `as unknown as`). Fix the type boundary instead of adding casts, or update the documented baseline only for legacy debt.',
    );
    for (const addition of additions.slice(0, 100)) {
      console.error(`  ${addition.key} count ${addition.count} > baseline ${addition.allowed}`);
    }
    if (additions.length > 100) console.error(`  ...and ${additions.length - 100} more`);
    return 1;
  }

  if (stale.length > 0) {
    console.warn(
      `Type escape ratchet notice: ${stale.length} stale baseline entr${stale.length === 1 ? 'y' : 'ies'} can be pruned with --write-baseline.`,
    );
    for (const key of stale.slice(0, 20)) console.warn(`  stale: ${key}`);
    if (stale.length > 20) console.warn(`  ...and ${stale.length - 20} more`);
    if (argv.includes('--strict-stale')) return 1;
  }

  const total = current.reduce((sum, entry) => sum + entry.count, 0);
  console.log(
    `Type escape ratchet passed (${total} existing escape(s) across ${productionRoots.length} production and ${testRoots.length} test root(s), 0 new).`,
  );
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  process.exit(runCli());
}
