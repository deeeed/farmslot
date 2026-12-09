#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path, { dirname, join, relative, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { buildEslintArgs, repoEslintCacheLocation } from './eslint-cache.mjs';

const scriptPath = fileURLToPath(import.meta.url);
const defaultRepoRoot = dirname(dirname(dirname(scriptPath)));
const commandCenterRequire = createRequire(
  join(defaultRepoRoot, 'apps/command-center/package.json'),
);
const eslintPackagePath = commandCenterRequire.resolve('eslint/package.json');
const eslintBin = join(dirname(eslintPackagePath), 'bin/eslint.js');

export function normalizeRepoRelative(filePath, repoRoot = defaultRepoRoot) {
  const abs = path.isAbsolute(filePath) ? filePath : path.resolve(repoRoot, filePath);
  return relative(repoRoot, abs).split(sep).join('/');
}

export function parseCliArgs(argv) {
  let fix = false;
  let writeBaseline = false;
  let strictStale = false;
  let root;
  let baseline;
  let hasFilesFlag = false;
  const files = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--fix') {
      fix = true;
    } else if (arg === '--write-baseline') {
      writeBaseline = true;
    } else if (arg === '--strict-stale') {
      strictStale = true;
    } else if (arg === '--root' && argv[i + 1]) {
      root = argv[++i];
    } else if (arg === '--baseline' && argv[i + 1]) {
      baseline = argv[++i];
    } else if (arg === '--files') {
      hasFilesFlag = true;
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        files.push(argv[++i]);
      }
    } else if (arg.startsWith('--files=')) {
      hasFilesFlag = true;
      files.push(
        ...arg
          .slice('--files='.length)
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean),
      );
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { fix, writeBaseline, strictStale, root, baseline, hasFilesFlag, files };
}

function runEslint({ repoRoot, fix, files, cacheLocation }) {
  mkdirSync(dirname(cacheLocation), { recursive: true });
  const scoped = Array.isArray(files);
  const args = buildEslintArgs({
    cacheLocation,
    fix,
    targets: scoped ? files : undefined,
    noWarnIgnored: scoped,
  });
  const result = spawnSync(process.execPath, [eslintBin, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024 * 50,
    env: { ...process.env, FARMSLOT_ESLINT_RATCHET: '1' },
  });
  if (result.error) throw result.error;
  if (result.signal) {
    process.stderr.write(result.stderr);
    throw new Error(`ESLint terminated by signal ${result.signal}`);
  }
  if ((result.status ?? 0) > 1) {
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    throw new Error(`ESLint failed with fatal status ${result.status}`);
  }
  const output = result.stdout.trim();
  if (!output) {
    process.stderr.write(result.stderr);
    throw new Error('ESLint produced no JSON output; refusing to pass the ratchet silently.');
  }
  try {
    return JSON.parse(output);
  } catch (error) {
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    throw error;
  }
}

export function summarize(results, repoRoot = defaultRepoRoot) {
  const counts = new Map();
  for (const fileResult of results) {
    const file = relative(repoRoot, fileResult.filePath).split(sep).join('/');
    for (const message of fileResult.messages) {
      const ruleId = message.ruleId ?? 'fatal-parse-error';
      const key = `${file}:${ruleId}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

function keyFile(key) {
  const lastColon = key.lastIndexOf(':');
  return lastColon >= 0 ? key.slice(0, lastColon) : key;
}

export function evaluateRatchet({ current, baselineEntries, scopedFiles = null }) {
  const baseline = new Map((baselineEntries ?? []).map((entry) => [entry.key, entry.count]));
  const additions = current
    .map((entry) => ({ ...entry, allowed: baseline.get(entry.key) ?? 0 }))
    .filter((entry) => entry.count > entry.allowed);

  const currentKeys = new Set(current.map((entry) => entry.key));
  const scopedSet = scopedFiles ? new Set(scopedFiles) : null;
  const stale = [...baseline.keys()].filter((key) => {
    if (scopedSet && !scopedSet.has(keyFile(key))) return false;
    return !currentKeys.has(key);
  });

  const total = current.reduce((sum, entry) => sum + entry.count, 0);
  return { additions, stale, total };
}

export function runCli(argv = process.argv.slice(2)) {
  const options = parseCliArgs(argv);
  const rawRoot = options.root ? path.resolve(options.root) : defaultRepoRoot;
  const repoRoot = existsSync(rawRoot) ? realpathSync(rawRoot) : rawRoot;
  const baselinePath = options.baseline
    ? path.resolve(repoRoot, options.baseline)
    : join(repoRoot, 'scripts/quality/eslint-baseline.json');

  if (options.writeBaseline && options.hasFilesFlag) {
    console.error('--write-baseline cannot be combined with --files.');
    return 1;
  }

  let scopedFiles = null;
  if (options.hasFilesFlag) {
    scopedFiles = [
      ...new Set(
        options.files
          .map((file) => normalizeRepoRelative(file, repoRoot))
          .filter((rel) => existsSync(join(repoRoot, rel))),
      ),
    ];
    if (scopedFiles.length === 0) {
      console.log('ESLint ratchet passed (0 existing file(s) to lint).');
      return 0;
    }
  }

  const cacheLocation =
    repoRoot === defaultRepoRoot
      ? repoEslintCacheLocation({ repoRoot, eslintPackagePath })
      : join(repoRoot, '.cache', 'eslint', 'ratchet.cache');

  const current = summarize(
    runEslint({ repoRoot, fix: options.fix, files: scopedFiles, cacheLocation }),
    repoRoot,
  );

  if (options.writeBaseline) {
    process.stdout.write(`${JSON.stringify({ version: 2, baseline: current }, null, 2)}\n`);
    return 0;
  }

  if (!existsSync(baselinePath)) {
    console.error(
      `Missing ESLint baseline at ${baselinePath}. Run: node scripts/quality/check-eslint-ratchet.mjs --write-baseline > scripts/quality/eslint-baseline.json`,
    );
    return 1;
  }

  const parsed = JSON.parse(readFileSync(baselinePath, 'utf8'));
  if (parsed.version !== 2) {
    console.error(`Unsupported ESLint baseline version ${parsed.version}; expected 2.`);
    return 1;
  }

  const { additions, stale, total } = evaluateRatchet({
    current,
    baselineEntries: parsed.baseline,
    scopedFiles,
  });

  if (additions.length > 0) {
    console.error('New ESLint issue(s) detected. Fix the root cause instead of suppressing rules.');
    for (const addition of additions.slice(0, 100)) {
      console.error(`  ${addition.key} count ${addition.count} > baseline ${addition.allowed}`);
    }
    if (additions.length > 100) console.error(`  ...and ${additions.length - 100} more`);
    return 1;
  }

  if (stale.length > 0) {
    console.warn(`ESLint ratchet notice: ${stale.length} stale baseline entries can be pruned.`);
    for (const key of stale.slice(0, 20)) console.warn(`  stale: ${key}`);
    if (stale.length > 20) console.warn(`  ...and ${stale.length - 20} more`);
    if (options.strictStale) return 1;
  }

  const scopeNote = scopedFiles ? ` across ${scopedFiles.length} file(s)` : '';
  console.log(`ESLint ratchet passed (${total} existing issue(s)${scopeNote}, 0 new).`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  process.exit(runCli());
}
