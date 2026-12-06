#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { isMainModule } from './lib/step-timing.mjs';

export const BASELINE_VERSION = 1;
export const DEFAULT_MAX_JSON_BYTES = 200 * 1024;
export const DEFAULT_BASELINE_RELATIVE_PATH = 'scripts/quality/docs-hygiene-baseline.json';

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ALLOWED_DOCS_MEDIA_PREFIXES = ['docs/assets/'];
const MEDIA_EXT_PATTERN = /\.(?:png|jpe?g|gif|webp|mp4|mov|webm)$/i;
const FORBIDDEN_SCRATCH_PATTERNS = [
  { kind: 'scratch-dir', pattern: /(?:^|\/)\.om[cx]\// },
  { kind: 'tmp-file', pattern: /(?:^|\/)[^/]+\.tmp$/i },
];

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function listTrackedFiles(repoRoot) {
  const result = spawnSync('git', ['ls-files', '-z'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024 * 50,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr?.trim() || `git ls-files exited with status ${result.status}`);
  }
  return result.stdout.split('\0').filter(Boolean).sort(compareStrings);
}

export function isAllowedDocsMediaPath(file) {
  return ALLOWED_DOCS_MEDIA_PREFIXES.some((prefix) => file.startsWith(prefix));
}

export function scanDocsHygiene(repoRoot, { files, maxJsonBytes = DEFAULT_MAX_JSON_BYTES } = {}) {
  const tracked = files ?? listTrackedFiles(repoRoot);
  const scratchFiles = [];
  const docsMedia = [];
  const largeDocsJson = [];

  for (const file of tracked) {
    for (const rule of FORBIDDEN_SCRATCH_PATTERNS) {
      if (rule.pattern.test(file)) {
        scratchFiles.push({ file, kind: rule.kind });
        break;
      }
    }

    if (!file.startsWith('docs/')) continue;

    if (MEDIA_EXT_PATTERN.test(file) && !isAllowedDocsMediaPath(file)) {
      docsMedia.push(file);
      continue;
    }

    if (file.endsWith('.json')) {
      const fullPath = path.join(repoRoot, file);
      const stat = lstatSync(fullPath, { throwIfNoEntry: false });
      if (stat?.isFile() && stat.size > maxJsonBytes) {
        largeDocsJson.push({ file, bytes: stat.size });
      }
    }
  }

  return {
    scratchFiles: scratchFiles.sort((a, b) => compareStrings(a.file, b.file)),
    docsMedia: docsMedia.sort(compareStrings),
    largeDocsJson: largeDocsJson.sort((a, b) => compareStrings(a.file, b.file)),
  };
}

export function buildBaselineObject(scan, { maxJsonBytes = DEFAULT_MAX_JSON_BYTES } = {}) {
  const largeJson = {};
  for (const entry of [...scan.largeDocsJson].sort((a, b) => compareStrings(a.file, b.file))) {
    largeJson[entry.file] = entry.bytes;
  }
  return {
    version: BASELINE_VERSION,
    maxJsonBytes,
    media: [...scan.docsMedia].sort(compareStrings),
    largeJson,
  };
}

export function parseBaseline(raw, baselinePath) {
  const parsed = JSON.parse(raw);
  if (
    parsed?.version !== BASELINE_VERSION ||
    !Array.isArray(parsed.media) ||
    typeof parsed.largeJson !== 'object' ||
    !parsed.largeJson
  ) {
    throw new Error(
      `Unsupported docs-hygiene baseline schema at ${baselinePath}; expected version ${BASELINE_VERSION}.`,
    );
  }
  const media = new Set(parsed.media);
  const largeJson = new Map();
  for (const [file, bytes] of Object.entries(parsed.largeJson)) {
    if (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes <= 0) {
      throw new Error(`Invalid baseline byte size for ${file} in ${baselinePath}`);
    }
    largeJson.set(file, bytes);
  }
  return { media, largeJson };
}

export function evaluateDocsHygiene(scan, baseline) {
  const scratchViolations = [...scan.scratchFiles];
  const newMedia = scan.docsMedia.filter((file) => !baseline.media.has(file));
  const currentMediaSet = new Set(scan.docsMedia);
  const staleMedia = [...baseline.media]
    .filter((file) => !currentMediaSet.has(file))
    .sort(compareStrings);

  const newLargeJson = [];
  const grownLargeJson = [];
  const shrunkLargeJson = [];
  const currentJsonMap = new Map(scan.largeDocsJson.map((entry) => [entry.file, entry.bytes]));

  for (const entry of scan.largeDocsJson) {
    const allowed = baseline.largeJson.get(entry.file);
    if (allowed === undefined) {
      newLargeJson.push(entry);
    } else if (entry.bytes > allowed) {
      grownLargeJson.push({ ...entry, baselineBytes: allowed, delta: entry.bytes - allowed });
    } else if (entry.bytes < allowed) {
      shrunkLargeJson.push({ ...entry, baselineBytes: allowed, saved: allowed - entry.bytes });
    }
  }

  const staleLargeJson = [...baseline.largeJson.entries()]
    .filter(([file]) => !currentJsonMap.has(file))
    .map(([file, baselineBytes]) => ({ file, baselineBytes }))
    .sort((a, b) => compareStrings(a.file, b.file));

  return {
    scratchViolations,
    newMedia,
    newLargeJson,
    grownLargeJson,
    staleMedia,
    staleLargeJson,
    shrunkLargeJson,
    violationsCount:
      scratchViolations.length + newMedia.length + newLargeJson.length + grownLargeJson.length,
  };
}

function stringArg(argv, name) {
  const idx = argv.indexOf(`--${name}`);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

function numberArg(argv, name, fallback) {
  const idx = argv.indexOf(`--${name}`);
  if (idx < 0) return fallback;
  const value = Number(argv[idx + 1]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function runCli(argv = process.argv.slice(2)) {
  const repoRoot = path.resolve(stringArg(argv, 'root') ?? DEFAULT_REPO_ROOT);
  const baselinePath = path.resolve(
    repoRoot,
    stringArg(argv, 'baseline') ?? DEFAULT_BASELINE_RELATIVE_PATH,
  );
  const baselineRel = path.relative(repoRoot, baselinePath).split(path.sep).join('/');
  const maxJsonBytes = numberArg(argv, 'max-json-bytes', DEFAULT_MAX_JSON_BYTES);
  const updateBaseline = argv.includes('--update-baseline');
  const writeBaseline = argv.includes('--write-baseline');
  const strictStale = argv.includes('--strict-stale');

  const scan = scanDocsHygiene(repoRoot, { maxJsonBytes });

  if (updateBaseline || writeBaseline) {
    const serialized = `${JSON.stringify(buildBaselineObject(scan, { maxJsonBytes }), null, 2)}\n`;
    if (updateBaseline) {
      writeFileSync(baselinePath, serialized, 'utf8');
      console.log(
        `[docs-hygiene] Updated ${baselineRel} (${scan.docsMedia.length} legacy media file(s), ${scan.largeDocsJson.length} legacy >${Math.round(maxJsonBytes / 1024)}KB JSON file(s)).`,
      );
    } else {
      process.stdout.write(serialized);
    }
    return 0;
  }

  if (!existsSync(baselinePath)) {
    console.error(
      `[docs-hygiene] Missing baseline at ${baselineRel}. ` +
        'Generate it with: node scripts/quality/check-docs-hygiene.mjs --update-baseline',
    );
    return 1;
  }

  const baseline = parseBaseline(readFileSync(baselinePath, 'utf8'), baselineRel);
  const report = evaluateDocsHygiene(scan, baseline);

  if (report.violationsCount > 0) {
    console.error(
      `[docs-hygiene] Repository & docs hygiene guard failed (${report.violationsCount} violation(s)).`,
    );
    for (const item of report.scratchViolations) {
      console.error(
        `  SCRATCH (${item.kind}): ${item.file} — remove tracked scratch file from git`,
      );
    }
    for (const file of report.newMedia) {
      console.error(
        `  MEDIA: ${file} — do not commit screenshots/videos under docs/ (only intentional diagrams under docs/assets/ are permitted)`,
      );
    }
    for (const item of report.newLargeJson) {
      console.error(
        `  LARGE-JSON: ${item.file} (${item.bytes} bytes > ${maxJsonBytes} byte limit) — avoid committing raw JSON evidence dumps under docs/`,
      );
    }
    for (const item of report.grownLargeJson) {
      console.error(
        `  GROWN-JSON: ${item.file} (${item.bytes} bytes > frozen baseline ${item.baselineBytes}, +${item.delta} bytes)`,
      );
    }
    return 1;
  }

  const staleCount =
    report.staleMedia.length + report.staleLargeJson.length + report.shrunkLargeJson.length;
  if (staleCount > 0) {
    console.warn(
      `[docs-hygiene] Ratchet notice: ${staleCount} baseline entr${staleCount === 1 ? 'y' : 'ies'} can be pruned with: node scripts/quality/check-docs-hygiene.mjs --update-baseline`,
    );
    for (const file of report.staleMedia.slice(0, 20)) {
      console.warn(`  stale media: ${file}`);
    }
    for (const item of report.staleLargeJson.slice(0, 20)) {
      console.warn(`  stale json:  ${item.file} (was ${item.baselineBytes} bytes)`);
    }
    for (const item of report.shrunkLargeJson.slice(0, 20)) {
      console.warn(`  shrunk json: ${item.file} (${item.baselineBytes} -> ${item.bytes} bytes)`);
    }
    if (strictStale) return 1;
  }

  console.log(
    `[docs-hygiene] Guard passed (0 tracked scratch files, ${scan.docsMedia.length} frozen legacy media, ${scan.largeDocsJson.length} frozen legacy >${Math.round(maxJsonBytes / 1024)}KB JSON).`,
  );
  return 0;
}

if (isMainModule(import.meta.url)) {
  process.exit(runCli());
}
