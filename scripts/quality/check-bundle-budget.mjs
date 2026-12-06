#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { isMainModule } from './lib/step-timing.mjs';

export const BUDGET_VERSION = 1;
export const DEFAULT_DIST_RELATIVE_PATH = 'apps/command-center/ui/dist';
export const DEFAULT_BUDGET_RELATIVE_PATH = 'scripts/quality/bundle-budget.json';
export const DEFAULT_HEADROOM_RATIO = 0.1;

const SCRIPT_TAG_RE = /<script\b([^>]*)>/gi;
const LINK_TAG_RE = /<link\b([^>]*)>/gi;
const ATTR_TYPE_MODULE_RE = /\btype\s*=\s*(?:"module"|'module'|module(?:\s|$))/i;
const ATTR_REL_MODULEPRELOAD_RE =
  /\brel\s*=\s*(?:"modulepreload"|'modulepreload'|modulepreload(?:\s|$))/i;
const ATTR_SRC_RE = /\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i;
const ATTR_HREF_RE = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i;
const STATIC_IMPORT_RE =
  /(?:import|export)\s+[^'"]*?\sfrom\s*['"](\.\/[^'"]+\.js)['"]|import\s*['"](\.\/[^'"]+\.js)['"]/g;
const DYNAMIC_IMPORT_RE = /import\(\s*['"](\.\/[^'"]+\.js)['"]\s*\)/g;

function formatKb(bytes) {
  return `${(bytes / 1000).toFixed(2)} kB`;
}

function stringArg(argv, name) {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

function numberArg(argv, name, fallback) {
  const raw = stringArg(argv, name);
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function normalizeAssetPath(rawHref, distDir) {
  if (typeof rawHref !== 'string') return null;
  const cleaned = rawHref.trim().replace(/[?#].*$/, '');
  if (!cleaned || /^https?:\/\//i.test(cleaned) || cleaned.startsWith('data:')) return null;
  const assetsMarker = cleaned.indexOf('assets/');
  const rel = assetsMarker >= 0 ? cleaned.slice(assetsMarker) : cleaned.replace(/^\.?\//, '');
  const normalized = path.posix.normalize(rel);
  if (normalized.startsWith('..') || !normalized.endsWith('.js')) return null;
  return existsSync(path.join(distDir, normalized)) ? normalized : null;
}

export function extractHtmlEntryAssets(html, distDir) {
  const refs = new Set();
  SCRIPT_TAG_RE.lastIndex = 0;
  for (let match = SCRIPT_TAG_RE.exec(html); match; match = SCRIPT_TAG_RE.exec(html)) {
    const attrs = match[1] ?? '';
    if (!ATTR_TYPE_MODULE_RE.test(attrs)) continue;
    const srcMatch = ATTR_SRC_RE.exec(attrs);
    const src = srcMatch ? (srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '') : '';
    const rel = normalizeAssetPath(src, distDir);
    if (rel) refs.add(rel);
  }
  LINK_TAG_RE.lastIndex = 0;
  for (let match = LINK_TAG_RE.exec(html); match; match = LINK_TAG_RE.exec(html)) {
    const attrs = match[1] ?? '';
    if (!ATTR_REL_MODULEPRELOAD_RE.test(attrs)) continue;
    const hrefMatch = ATTR_HREF_RE.exec(attrs);
    const href = hrefMatch ? (hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? '') : '';
    const rel = normalizeAssetPath(href, distDir);
    if (rel) refs.add(rel);
  }
  return [...refs].sort();
}

function readViteManifest(distDir) {
  const manifestPath = path.join(distDir, '.vite', 'manifest.json');
  if (!existsSync(manifestPath)) return null;
  return JSON.parse(readFileSync(manifestPath, 'utf8'));
}

function collectFromManifest(manifest, htmlEntries, eagerDynamicEntryNames) {
  const byFile = new Map();
  for (const [key, entry] of Object.entries(manifest)) {
    if (entry && typeof entry.file === 'string') byFile.set(entry.file, { key, entry });
  }
  const eagerNames = new Set(eagerDynamicEntryNames);
  const coldStart = new Map();

  const visitKey = (key) => {
    const entry = manifest[key];
    if (!entry || typeof entry.file !== 'string' || !entry.file.endsWith('.js')) return;
    if (coldStart.has(entry.file)) return;
    coldStart.set(entry.file, {
      file: entry.file,
      key,
      name: entry.name ?? '',
      src: entry.src ?? '',
    });
    for (const staticImp of entry.imports ?? []) visitKey(staticImp);
    for (const dynImp of entry.dynamicImports ?? []) {
      const target = manifest[dynImp];
      if (!target) continue;
      const targetName = target.name ?? '';
      const targetSrc = target.src ?? '';
      if (eagerNames.has(targetName) || eagerNames.has(path.posix.basename(targetSrc, '.ts'))) {
        visitKey(dynImp);
      }
    }
  };

  for (const file of htmlEntries) {
    const record = byFile.get(file);
    if (record) visitKey(record.key);
    else coldStart.set(file, { file, key: file, name: '', src: '' });
  }
  return coldStart;
}

function collectFromSourceFallback(distDir, htmlEntries, eagerDynamicEntryNames) {
  const coldStart = new Map();
  const eagerNames = new Set(eagerDynamicEntryNames);

  const visitFile = (relFile) => {
    if (coldStart.has(relFile)) return;
    const absPath = path.join(distDir, relFile);
    if (!existsSync(absPath)) return;
    coldStart.set(relFile, { file: relFile, key: relFile, name: '', src: '' });
    const source = readFileSync(absPath, 'utf8');
    const dir = path.posix.dirname(relFile);

    STATIC_IMPORT_RE.lastIndex = 0;
    for (let match = STATIC_IMPORT_RE.exec(source); match; match = STATIC_IMPORT_RE.exec(source)) {
      const target = path.posix.normalize(path.posix.join(dir, match[1] ?? match[2]));
      visitFile(target);
    }
    DYNAMIC_IMPORT_RE.lastIndex = 0;
    for (
      let match = DYNAMIC_IMPORT_RE.exec(source);
      match;
      match = DYNAMIC_IMPORT_RE.exec(source)
    ) {
      const target = path.posix.normalize(path.posix.join(dir, match[1]));
      const base = path.posix.basename(target, '.js');
      const stem = base.replace(/-[A-Za-z0-9_-]{6,}$/, '');
      if (eagerNames.has(stem) || eagerNames.has(base)) visitFile(target);
    }
  };

  for (const file of htmlEntries) visitFile(file);
  return coldStart;
}

export function measureBundle(distDir, options = {}) {
  const indexHtmlPath = path.join(distDir, 'index.html');
  if (!existsSync(indexHtmlPath)) {
    throw new Error(
      `Missing ${indexHtmlPath}. Build the UI first with: yarn --cwd apps/command-center/ui build`,
    );
  }
  const eagerDynamicEntryNames = options.eagerDynamicEntryNames ?? ['start'];
  const html = readFileSync(indexHtmlPath, 'utf8');
  const htmlEntries = extractHtmlEntryAssets(html, distDir);
  if (htmlEntries.length === 0) {
    throw new Error(
      `No module <script> or <link rel="modulepreload"> JS entries found in ${indexHtmlPath}`,
    );
  }

  const manifest = readViteManifest(distDir);
  const graph = manifest
    ? collectFromManifest(manifest, htmlEntries, eagerDynamicEntryNames)
    : collectFromSourceFallback(distDir, htmlEntries, eagerDynamicEntryNames);

  const chunks = [];
  for (const meta of graph.values()) {
    const absPath = path.join(distDir, meta.file);
    const buffer = readFileSync(absPath);
    const gzipBytes = gzipSync(buffer, { level: 9 }).length;
    chunks.push({
      file: meta.file,
      name: meta.name,
      src: meta.src,
      isHtmlEntry: htmlEntries.includes(meta.file),
      rawBytes: buffer.length,
      gzipBytes,
      content: buffer.toString('utf8'),
    });
  }
  chunks.sort((a, b) => b.rawBytes - a.rawBytes || a.file.localeCompare(b.file));

  const initialEntryRawBytes = chunks.reduce((sum, chunk) => sum + chunk.rawBytes, 0);
  const initialEntryGzipBytes = chunks.reduce((sum, chunk) => sum + chunk.gzipBytes, 0);
  const maxRawChunk = chunks[0];
  const maxGzipChunk = [...chunks].sort((a, b) => b.gzipBytes - a.gzipBytes)[0];

  return {
    htmlEntries,
    chunks,
    initialEntryRawBytes,
    initialEntryGzipBytes,
    maxInitialChunkRawBytes: maxRawChunk.rawBytes,
    maxInitialChunkRawFile: maxRawChunk.file,
    maxInitialChunkGzipBytes: maxGzipChunk.gzipBytes,
    maxInitialChunkGzipFile: maxGzipChunk.file,
  };
}

export function evaluateBundleBudget(measurement, budgetConfig) {
  const failures = [];
  const limits = budgetConfig.budgets ?? {};

  const checkLimit = (metric, actual, limit, detail = '') => {
    if (typeof limit !== 'number' || !Number.isFinite(limit)) return;
    if (actual > limit) {
      failures.push({
        kind: 'size',
        metric,
        actual,
        limit,
        over: actual - limit,
        detail,
      });
    }
  };

  checkLimit('initialEntryRawBytes', measurement.initialEntryRawBytes, limits.initialEntryRawBytes);
  checkLimit(
    'initialEntryGzipBytes',
    measurement.initialEntryGzipBytes,
    limits.initialEntryGzipBytes,
  );
  checkLimit(
    'maxInitialChunkRawBytes',
    measurement.maxInitialChunkRawBytes,
    limits.maxInitialChunkRawBytes,
    measurement.maxInitialChunkRawFile,
  );
  checkLimit(
    'maxInitialChunkGzipBytes',
    measurement.maxInitialChunkGzipBytes,
    limits.maxInitialChunkGzipBytes,
    measurement.maxInitialChunkGzipFile,
  );

  const forbiddenVendors = budgetConfig.forbiddenEagerVendors ?? [];
  const forbiddenSignatures = budgetConfig.forbiddenEagerContentSignatures ?? [];

  for (const chunk of measurement.chunks) {
    const metadataHaystack = `${chunk.file} ${chunk.name} ${chunk.src}`.toLowerCase();
    for (const vendor of forbiddenVendors) {
      const needle = vendor.toLowerCase();
      if (metadataHaystack.includes(needle)) {
        failures.push({
          kind: 'forbidden-vendor',
          vendor,
          file: chunk.file,
          reason: `chunk identity matched forbidden eager vendor "${vendor}"`,
        });
      }
    }
    for (const sig of forbiddenSignatures) {
      if (sig?.pattern && chunk.content.includes(sig.pattern)) {
        failures.push({
          kind: 'forbidden-vendor',
          vendor: sig.vendor ?? sig.pattern,
          file: chunk.file,
          reason: `chunk content matched forbidden eager signature "${sig.pattern}"`,
        });
      }
    }
  }

  return { ok: failures.length === 0, failures };
}

function roundBudget(bytes, headroomRatio) {
  return Math.ceil((bytes * (1 + headroomRatio)) / 5000) * 5000;
}

export function buildBudgetObject(
  measurement,
  previousConfig = {},
  headroomRatio = DEFAULT_HEADROOM_RATIO,
) {
  return {
    version: BUDGET_VERSION,
    distDir: previousConfig.distDir ?? DEFAULT_DIST_RELATIVE_PATH,
    eagerDynamicEntryNames: previousConfig.eagerDynamicEntryNames ?? ['start'],
    budgets: {
      initialEntryRawBytes: roundBudget(measurement.initialEntryRawBytes, headroomRatio),
      initialEntryGzipBytes: roundBudget(measurement.initialEntryGzipBytes, headroomRatio),
      maxInitialChunkRawBytes: roundBudget(measurement.maxInitialChunkRawBytes, headroomRatio),
      maxInitialChunkGzipBytes: roundBudget(measurement.maxInitialChunkGzipBytes, headroomRatio),
    },
    forbiddenEagerVendors: previousConfig.forbiddenEagerVendors ?? [
      'monaco',
      'mermaid',
      'xterm',
      'diff2html',
      'shiki',
      'qrcode',
    ],
    forbiddenEagerContentSignatures: previousConfig.forbiddenEagerContentSignatures ?? [
      { vendor: 'monaco', pattern: 'MonacoEnvironment' },
      { vendor: 'mermaid', pattern: 'mermaidAPI' },
      { vendor: 'xterm', pattern: 'xterm-rows' },
      { vendor: 'diff2html', pattern: 'd2h-wrapper' },
      { vendor: 'dompurify', pattern: 'DOMPurify' },
    ],
  };
}

function formatFailureLine(failure) {
  if (failure.kind === 'forbidden-vendor') {
    return `  EAGER-VENDOR  ${failure.vendor} found in ${failure.file} (${failure.reason})`;
  }
  const suffix = failure.detail ? ` [${failure.detail}]` : '';
  return (
    `  OVER-BUDGET   ${failure.metric}${suffix}: ` +
    `${formatKb(failure.actual)} (${failure.actual} B) > budget ${formatKb(failure.limit)} (${failure.limit} B) ` +
    `(+${formatKb(failure.over)})`
  );
}

export function runCli(argv = process.argv.slice(2)) {
  const defaultRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const repoRoot = path.resolve(stringArg(argv, 'root') ?? defaultRepoRoot);
  const budgetPath = path.resolve(
    repoRoot,
    stringArg(argv, 'budget') ?? stringArg(argv, 'baseline') ?? DEFAULT_BUDGET_RELATIVE_PATH,
  );
  const budgetRel = path.relative(repoRoot, budgetPath).split(path.sep).join('/');
  const updateBaseline = argv.includes('--update-baseline');
  const writeBaseline = argv.includes('--write-baseline');
  const emitJson = argv.includes('--json');
  const headroom = numberArg(argv, 'headroom', DEFAULT_HEADROOM_RATIO);

  const existingConfig = existsSync(budgetPath)
    ? JSON.parse(readFileSync(budgetPath, 'utf8'))
    : null;
  if (!existingConfig && !updateBaseline && !writeBaseline) {
    console.error(
      `[bundle-budget] Missing budget config at ${budgetRel}. ` +
        'Generate it with: node scripts/quality/check-bundle-budget.mjs --update-baseline',
    );
    return 1;
  }

  const distRel = stringArg(argv, 'dist') ?? existingConfig?.distDir ?? DEFAULT_DIST_RELATIVE_PATH;
  const distDir = path.resolve(repoRoot, distRel);

  let measurement;
  try {
    measurement = measureBundle(distDir, {
      eagerDynamicEntryNames: existingConfig?.eagerDynamicEntryNames ?? ['start'],
    });
  } catch (error) {
    console.error(`[bundle-budget] ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  if (updateBaseline || writeBaseline) {
    const updated = buildBudgetObject(measurement, existingConfig ?? {}, headroom);
    const serialized = `${JSON.stringify(updated, null, 2)}\n`;
    if (updateBaseline) {
      mkdirSync(path.dirname(budgetPath), { recursive: true });
      writeFileSync(budgetPath, serialized, 'utf8');
      console.log(
        `[bundle-budget] Updated ${budgetRel} (cold-start: ${formatKb(measurement.initialEntryRawBytes)} raw / ` +
          `${formatKb(measurement.initialEntryGzipBytes)} gzip, headroom=${Math.round(headroom * 100)}%).`,
      );
    } else {
      process.stdout.write(serialized);
    }
    return 0;
  }

  const report = evaluateBundleBudget(measurement, existingConfig);
  if (emitJson) {
    console.log(
      JSON.stringify(
        {
          ok: report.ok,
          initialEntryRawBytes: measurement.initialEntryRawBytes,
          initialEntryGzipBytes: measurement.initialEntryGzipBytes,
          maxInitialChunkRawBytes: measurement.maxInitialChunkRawBytes,
          maxInitialChunkRawFile: measurement.maxInitialChunkRawFile,
          maxInitialChunkGzipBytes: measurement.maxInitialChunkGzipBytes,
          maxInitialChunkGzipFile: measurement.maxInitialChunkGzipFile,
          chunks: measurement.chunks.map(({ file, isHtmlEntry, rawBytes, gzipBytes }) => ({
            file,
            isHtmlEntry,
            rawBytes,
            gzipBytes,
          })),
          failures: report.failures,
        },
        null,
        2,
      ),
    );
    return report.ok ? 0 : 1;
  }

  if (!report.ok) {
    console.error(
      `[bundle-budget] Blocking Command Center UI bundle budget failed (${report.failures.length} violation(s)):`,
    );
    for (const failure of report.failures) console.error(formatFailureLine(failure));
    console.error('[bundle-budget] Cold-start JS chunks:');
    for (const chunk of measurement.chunks) {
      console.error(
        `  - ${chunk.file}: ${formatKb(chunk.rawBytes)} raw / ${formatKb(chunk.gzipBytes)} gzip`,
      );
    }
    console.error(
      '[bundle-budget] Action: lazy-load heavy panels/editors/libraries via dynamic import() ' +
        '(see apps/command-center/ui/src/components/app-shell/lazy-panels.ts) instead of adding them to the cold-start graph.',
    );
    return 1;
  }

  console.log(
    `[bundle-budget] Passed (${measurement.chunks.length} cold-start chunk(s): ` +
      `${formatKb(measurement.initialEntryRawBytes)} raw <= ${formatKb(existingConfig.budgets.initialEntryRawBytes)}, ` +
      `${formatKb(measurement.initialEntryGzipBytes)} gzip <= ${formatKb(existingConfig.budgets.initialEntryGzipBytes)}; ` +
      `max chunk ${measurement.maxInitialChunkRawFile} ${formatKb(measurement.maxInitialChunkRawBytes)} raw / ` +
      `${formatKb(measurement.maxInitialChunkGzipBytes)} gzip; 0 forbidden eager vendors).`,
  );
  return 0;
}

if (isMainModule(import.meta.url)) {
  process.exit(runCli());
}
