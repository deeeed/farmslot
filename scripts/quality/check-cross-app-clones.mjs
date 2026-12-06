#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { isMainModule } from './lib/step-timing.mjs';
import {
  compareStrings,
  DEFAULT_REPO_ROOT,
  numberArg,
  scriptKindFor,
  stringArg,
  ts,
  walkSourceFiles,
} from './lib/ts-ast-utils.mjs';

export const BASELINE_VERSION = 1;
export const DEFAULT_MIN_LINES = 25;
export const DEFAULT_BASELINE_RELATIVE_PATH = 'scripts/quality/cross-app-clones-baseline.json';

const COMPANION_ROOT = 'apps/companion/src';
const COMMAND_CENTER_ROOT = 'apps/command-center/ui/src';
const TS_EXT_PATTERN = /\.tsx?$/;
const IGNORED_RELATIVE_PREFIXES = ['apps/command-center/ui/src/dev/'];
const TRIVIAL_LINE_PATTERN = /^[{}\[\]();,]+$/;

function hasAtLeastLines(source, minLines) {
  let lines = 1;
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) {
      lines += 1;
      if (lines >= minLines) return true;
    }
  }
  return lines >= minLines;
}

export function normalizeSourceLines(file, source) {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, scriptKindFor(file));
  const tokensByLine = new Map();
  let line = 1;
  let cursor = 0;

  const advanceLineTo = (pos) => {
    while (cursor < pos) {
      if (source.charCodeAt(cursor) === 10) line += 1;
      cursor += 1;
    }
  };

  const pushToken = (lineNo, text) => {
    const cleaned = text.replace(/\s+/g, ' ').trim();
    if (!cleaned) return;
    const bucket = tokensByLine.get(lineNo);
    if (bucket) bucket.push(cleaned);
    else tokensByLine.set(lineNo, [cleaned]);
  };

  const visit = (node) => {
    if (
      node.kind === ts.SyntaxKind.EndOfFileToken ||
      (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode)
    ) {
      return;
    }
    const childCount = node.getChildCount(sf);
    if (childCount === 0) {
      const startPos = node.getStart(sf);
      const endPos = node.getEnd();
      if (endPos <= startPos) return;
      advanceLineTo(startPos);
      const raw = source.slice(startPos, endPos);
      if (raw.includes('\n')) {
        const parts = raw.split('\n');
        for (let i = 0; i < parts.length; i += 1) {
          pushToken(line + i, parts[i]);
        }
      } else {
        pushToken(line, raw);
      }
      return;
    }
    for (const child of node.getChildren(sf)) {
      visit(child);
    }
  };

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) continue;
    visit(stmt);
  }

  const normalized = [];
  for (const [lineNo, tokens] of [...tokensByLine.entries()].sort((a, b) => a[0] - b[0])) {
    const joined = tokens.join(' ');
    if (joined.length === 0 || TRIVIAL_LINE_PATTERN.test(joined)) continue;
    normalized.push({ line: lineNo, text: joined });
  }
  return normalized;
}

export function detectCrossAppClones(
  companionFiles,
  commandCenterFiles,
  { minLines = DEFAULT_MIN_LINES } = {},
) {
  const lineToId = new Map();
  let nextId = 1;
  const encodeFile = (entry) => {
    const ids = new Int32Array(entry.lines.length);
    for (let i = 0; i < entry.lines.length; i += 1) {
      const text = entry.lines[i].text;
      let id = lineToId.get(text);
      if (id === undefined) {
        id = nextId++;
        lineToId.set(text, id);
      }
      ids[i] = id;
    }
    return { ...entry, ids };
  };

  const sideA = companionFiles.map(encodeFile).filter((f) => f.ids.length >= minLines);
  const sideB = commandCenterFiles.map(encodeFile).filter((f) => f.ids.length >= minLines);

  const windowIndex = new Map();
  for (let bIdx = 0; bIdx < sideB.length; bIdx += 1) {
    const ids = sideB[bIdx].ids;
    const limit = ids.length - minLines;
    for (let j = 0; j <= limit; j += 1) {
      const key = ids.subarray(j, j + minLines).join(',');
      const hits = windowIndex.get(key);
      if (hits) hits.push({ bIdx, startIdx: j });
      else windowIndex.set(key, [{ bIdx, startIdx: j }]);
    }
  }

  const clones = [];
  for (const fileA of sideA) {
    const idsA = fileA.ids;
    const limitA = idsA.length - minLines;
    for (let i = 0; i <= limitA; i += 1) {
      const key = idsA.subarray(i, i + minLines).join(',');
      const hits = windowIndex.get(key);
      if (!hits) continue;
      for (const { bIdx, startIdx: j } of hits) {
        const fileB = sideB[bIdx];
        const idsB = fileB.ids;
        if (i > 0 && j > 0 && idsA[i - 1] === idsB[j - 1]) continue;
        let len = minLines;
        while (i + len < idsA.length && j + len < idsB.length && idsA[i + len] === idsB[j + len]) {
          len += 1;
        }
        clones.push({
          companionFile: fileA.file,
          ccFile: fileB.file,
          companionStartLine: fileA.lines[i].line,
          companionEndLine: fileA.lines[i + len - 1].line,
          ccStartLine: fileB.lines[j].line,
          ccEndLine: fileB.lines[j + len - 1].line,
          normalizedLines: len,
        });
      }
    }
  }

  clones.sort(
    (a, b) =>
      compareStrings(a.companionFile, b.companionFile) ||
      compareStrings(a.ccFile, b.ccFile) ||
      a.companionStartLine - b.companionStartLine ||
      a.ccStartLine - b.ccStartLine,
  );
  return clones;
}

export function scanRepository(
  repoRoot = DEFAULT_REPO_ROOT,
  { minLines = DEFAULT_MIN_LINES } = {},
) {
  const walkOpts = {
    extPattern: TS_EXT_PATTERN,
    ignoredRelativePrefixes: IGNORED_RELATIVE_PREFIXES,
  };
  const companionPaths = walkSourceFiles(
    path.join(repoRoot, COMPANION_ROOT),
    repoRoot,
    walkOpts,
  ).sort(compareStrings);
  const ccPaths = walkSourceFiles(
    path.join(repoRoot, COMMAND_CENTER_ROOT),
    repoRoot,
    walkOpts,
  ).sort(compareStrings);
  const load = (file) => {
    const source = readFileSync(path.join(repoRoot, file), 'utf8');
    return {
      file,
      lines: hasAtLeastLines(source, minLines) ? normalizeSourceLines(file, source) : [],
    };
  };
  const companionFiles = companionPaths.map(load);
  const ccFiles = ccPaths.map(load);
  const clones = detectCrossAppClones(companionFiles, ccFiles, { minLines });
  return { companionPaths, ccPaths, clones };
}

export function summarizeClones(clones) {
  const grouped = new Map();
  for (const clone of clones) {
    const key = `${clone.companionFile}::${clone.ccFile}`;
    const bucket = grouped.get(key) ?? {
      key,
      companionFile: clone.companionFile,
      ccFile: clone.ccFile,
      blocks: 0,
      maxLines: 0,
      totalLines: 0,
      spans: [],
    };
    bucket.blocks += 1;
    bucket.maxLines = Math.max(bucket.maxLines, clone.normalizedLines);
    bucket.totalLines += clone.normalizedLines;
    bucket.spans.push(clone);
    grouped.set(key, bucket);
  }
  return [...grouped.values()].sort((a, b) => compareStrings(a.key, b.key));
}

export function buildBaselineObject(summary, { minLines = DEFAULT_MIN_LINES } = {}) {
  const entries = {};
  for (const item of [...summary].sort((a, b) => compareStrings(a.key, b.key))) {
    entries[item.key] = {
      blocks: item.blocks,
      maxLines: item.maxLines,
      totalLines: item.totalLines,
    };
  }
  return { version: BASELINE_VERSION, minLines, entries };
}

export function parseBaseline(raw, baselinePath, { expectedMinLines } = {}) {
  const parsed = JSON.parse(raw);
  if (
    parsed?.version !== BASELINE_VERSION ||
    !Number.isInteger(parsed.minLines) ||
    parsed.minLines <= 0 ||
    typeof parsed.entries !== 'object' ||
    !parsed.entries
  ) {
    throw new Error(`Unsupported cross-app-clones baseline schema at ${baselinePath}.`);
  }
  if (expectedMinLines !== undefined && parsed.minLines !== expectedMinLines) {
    throw new Error(
      `Cross-app clones baseline at ${baselinePath} was generated with minLines=${parsed.minLines}, but check ran with minLines=${expectedMinLines}.`,
    );
  }
  const map = new Map();
  for (const [key, val] of Object.entries(parsed.entries)) {
    if (
      !val ||
      typeof val !== 'object' ||
      !Number.isInteger(val.blocks) ||
      val.blocks <= 0 ||
      !Number.isInteger(val.maxLines) ||
      val.maxLines <= 0 ||
      !Number.isInteger(val.totalLines) ||
      val.totalLines <= 0
    ) {
      throw new Error(`Invalid baseline entry for ${key} in ${baselinePath}`);
    }
    map.set(key, { blocks: val.blocks, maxLines: val.maxLines, totalLines: val.totalLines });
  }
  return map;
}

export function evaluateClones(summary, baselineMap) {
  const currentMap = new Map(summary.map((entry) => [entry.key, entry]));
  const newPairs = [];
  const grownPairs = [];
  const shrunkPairs = [];
  const stalePairs = [];

  for (const item of summary) {
    const allowed = baselineMap.get(item.key);
    if (!allowed) {
      newPairs.push(item);
    } else if (
      item.blocks > allowed.blocks ||
      item.maxLines > allowed.maxLines ||
      item.totalLines > allowed.totalLines
    ) {
      grownPairs.push({ ...item, baseline: allowed });
    } else if (
      item.blocks < allowed.blocks ||
      item.maxLines < allowed.maxLines ||
      item.totalLines < allowed.totalLines
    ) {
      shrunkPairs.push({ ...item, baseline: allowed });
    }
  }

  for (const [key, allowed] of baselineMap.entries()) {
    if (!currentMap.has(key)) stalePairs.push({ key, ...allowed });
  }

  const byKey = (a, b) => compareStrings(a.key, b.key);
  return {
    newPairs: newPairs.sort(byKey),
    grownPairs: grownPairs.sort(byKey),
    shrunkPairs: shrunkPairs.sort(byKey),
    stalePairs: stalePairs.sort(byKey),
    violationsCount: newPairs.length + grownPairs.length,
  };
}

export function runCli(argv = process.argv.slice(2)) {
  const repoRoot = path.resolve(stringArg(argv, 'root') ?? DEFAULT_REPO_ROOT);
  const baselinePath = path.resolve(
    repoRoot,
    stringArg(argv, 'baseline') ?? DEFAULT_BASELINE_RELATIVE_PATH,
  );
  const baselineRel = path.relative(repoRoot, baselinePath).split(path.sep).join('/');
  const minLines = numberArg(argv, 'min-lines', DEFAULT_MIN_LINES);
  const writeBaseline = argv.includes('--write-baseline') || argv.includes('--update-baseline');
  const strictStale = argv.includes('--strict-stale');

  const { companionPaths, ccPaths, clones } = scanRepository(repoRoot, { minLines });
  const summary = summarizeClones(clones);

  if (writeBaseline) {
    const obj = buildBaselineObject(summary, { minLines });
    writeFileSync(baselinePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
    console.log(
      `[cross-app-clones] Updated ${baselineRel} (${clones.length} frozen clone block(s) across ${summary.length} file pair(s); scanned ${companionPaths.length} Companion vs ${ccPaths.length} Command Center files; min=${minLines} lines).`,
    );
    return 0;
  }

  if (!existsSync(baselinePath)) {
    console.error(
      `[cross-app-clones] Missing baseline at ${baselineRel}. Run: node scripts/quality/check-cross-app-clones.mjs --write-baseline`,
    );
    return 1;
  }

  const baselineMap = parseBaseline(readFileSync(baselinePath, 'utf8'), baselineRel, {
    expectedMinLines: minLines,
  });
  const report = evaluateClones(summary, baselineMap);

  if (report.violationsCount > 0) {
    console.error(
      `[cross-app-clones] Blocking cross-app clone guard failed (${report.newPairs.length} new pair(s), ${report.grownPairs.length} grown pair(s); min=${minLines} normalized lines).`,
    );
    for (const item of report.newPairs.slice(0, 50)) {
      const first = item.spans[0];
      console.error(
        `  NEW  ${item.key} (${item.blocks} block(s), max=${item.maxLines} lines; e.g. Companion L${first.companionStartLine}-L${first.companionEndLine} <-> CC L${first.ccStartLine}-L${first.ccEndLine})`,
      );
    }
    for (const item of report.grownPairs.slice(0, 50)) {
      console.error(
        `  GREW ${item.key} (blocks ${item.baseline.blocks}->${item.blocks}, max ${item.baseline.maxLines}->${item.maxLines}, total ${item.baseline.totalLines}->${item.totalLines})`,
      );
    }
    console.error(
      '[cross-app-clones] Action: extract shared logic into packages/protocol (or another shared @farmslot/* package) instead of duplicating code between Companion and Command Center.',
    );
    return 1;
  }

  const staleCount = report.stalePairs.length + report.shrunkPairs.length;
  if (staleCount > 0) {
    console.warn(
      `[cross-app-clones] Ratchet notice: ${report.stalePairs.length} stale and ${report.shrunkPairs.length} shrunk pair(s) can be tightened with --write-baseline.`,
    );
    for (const item of report.stalePairs.slice(0, 20)) {
      console.warn(`  stale:  ${item.key} (was ${item.blocks} block(s), total=${item.totalLines})`);
    }
    for (const item of report.shrunkPairs.slice(0, 20)) {
      console.warn(
        `  shrunk: ${item.key} (blocks ${item.baseline.blocks}->${item.blocks}, total ${item.baseline.totalLines}->${item.totalLines})`,
      );
    }
    if (strictStale) return 1;
  }

  console.log(
    `[cross-app-clones] Guard passed (${clones.length} frozen legacy block(s) across ${summary.length} pair(s), 0 new or grown; scanned ${companionPaths.length} Companion vs ${ccPaths.length} Command Center files).`,
  );
  return 0;
}

if (isMainModule(import.meta.url)) process.exit(runCli());
