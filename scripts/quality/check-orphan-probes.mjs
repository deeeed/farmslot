#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { isMainModule } from './lib/step-timing.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const PROBE_DIRS = ['apps/command-center/probes', 'apps/command-center/scripts/probes'];
export const SEARCH_ROOTS = [
  'scripts',
  'apps',
  'packages',
  'services',
  'docs',
  '.github',
  '.agents',
  'package.json',
];
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.cache', '.expo', 'coverage']);
const IGNORED_REFS = [
  /(?:^|\/)CHANGELOG\.md$/,
  /(?:^|\/)\.changes\/[^/]+\.md$/,
  /^scripts\/quality\/[^/]+-baseline\.json$/,
];

const isIgnoredRef = (rel) =>
  PROBE_DIRS.some((dir) => rel.startsWith(`${dir}/`)) || IGNORED_REFS.some((re) => re.test(rel));

function walkFiles(rootDir, roots, skipProbes) {
  const results = [];
  const visit = (absDir, relPrefix) => {
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!skipProbes || !PROBE_DIRS.includes(rel)) visit(path.join(absDir, entry.name), rel);
      } else if (entry.isFile() && (!skipProbes || !isIgnoredRef(rel))) results.push(rel);
    }
  };
  for (const root of roots) {
    const abs = path.join(rootDir, root);
    if (!existsSync(abs)) continue;
    if (statSync(abs).isFile()) {
      if (!skipProbes || !isIgnoredRef(root)) results.push(root);
    } else visit(abs, root);
  }
  return results;
}

function candidateRefFiles(rootDir) {
  const existing = SEARCH_ROOTS.filter((dir) => existsSync(path.join(rootDir, dir)));
  if (existing.length === 0) return [];
  if (existsSync(path.join(rootDir, '.git'))) {
    const args = ['grep', '-I', '-F', '-l', 'probes', '--', ...existing];
    args.push(...PROBE_DIRS.map((dir) => `:!${dir}/**`));
    const res = spawnSync('git', args, { cwd: rootDir, encoding: 'utf8', maxBuffer: 20e6 });
    if (res.status === 0 || res.status === 1) {
      return res.stdout.split('\n').filter((line) => line && !isIgnoredRef(line));
    }
  }
  return walkFiles(rootDir, existing, true);
}

const buildRefPattern = (name) => {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:probes[\\\\/]${escaped}|(?<![./\\\\])['"\`]${escaped}['"\`])`);
};

export function listProbes(rootDir) {
  const existing = PROBE_DIRS.filter((dir) => existsSync(path.join(rootDir, dir)));
  if (existing.length === 0) return [];
  let files;
  if (existsSync(path.join(rootDir, '.git'))) {
    const res = spawnSync('git', ['ls-files', '-z', '--', ...existing], {
      cwd: rootDir,
      encoding: 'utf8',
    });
    if (res.status === 0) {
      files = res.stdout.split('\0').filter((rel) => rel && existsSync(path.join(rootDir, rel)));
    }
  }
  files ??= walkFiles(rootDir, existing, false);
  return files.sort().map((rel) => ({ rel, name: path.posix.basename(rel) }));
}

export function findOrphanProbes(rootDir) {
  const probes = listProbes(rootDir);
  if (probes.length === 0) return { total: 0, orphans: [] };
  const remaining = new Map(probes.map((p) => [p.rel, buildRefPattern(p.name)]));
  for (const rel of candidateRefFiles(rootDir)) {
    let content;
    try {
      content = readFileSync(path.join(rootDir, rel), 'utf8');
    } catch {
      continue;
    }
    if (!content.includes('probes')) continue;
    for (const [probeRel, pattern] of remaining) {
      if (pattern.test(content)) remaining.delete(probeRel);
    }
    if (remaining.size === 0) break;
  }
  return { total: probes.length, orphans: [...remaining.keys()].sort() };
}

export function runCli(argv = process.argv.slice(2)) {
  const idx = argv.indexOf('--root');
  const rootDir = path.resolve(idx >= 0 && argv[idx + 1] ? argv[idx + 1] : DEFAULT_ROOT);
  const { total, orphans } = findOrphanProbes(rootDir);
  if (orphans.length > 0) {
    console.error(`[orphan-probes] Found ${orphans.length} unreferenced probe file(s):`);
    for (const file of orphans) console.error(`  ${file}`);
    console.error('Delete ad-hoc probes or reference them from a live harness, test, or doc.');
    return 1;
  }
  console.log(`[orphan-probes] Passed (${total} probe(s) verified referenced).`);
  return 0;
}

if (isMainModule(import.meta.url)) process.exit(runCli());
