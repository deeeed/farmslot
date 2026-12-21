#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { ALERT_GUARD_SOURCE, findNativeAlerts } from './lib/companion-alert-guard.mjs';
import { findFakeSheets } from './lib/companion-modal-guard.mjs';
import { isMainModule } from './lib/step-timing.mjs';
import {
  countLines,
  DEFAULT_BASELINE_RELATIVE_PATH,
  DEFAULT_CODE_THRESHOLD,
  parseBaseline,
} from './check-large-files.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../..');
const DEFAULT_COMPANION_SRC = path.join(REPO_ROOT, 'apps/companion/src');
const DEFAULT_BASELINE_PATH = path.join(REPO_ROOT, DEFAULT_BASELINE_RELATIVE_PATH);

export const THRESHOLDS = {
  appRoute: 200,
  tabRoute: DEFAULT_CODE_THRESHOLD,
  screen: 2100,
  controller: 1500,
  component: DEFAULT_CODE_THRESHOLD,
  sharedModule: 300,
};

/** Legacy workspace-only gate (PR 1); `all` is canonical after full refactor. */
const WORKSPACE_PREFIXES = [
  'app/slot/',
  'app/family/',
  'features/workspace-shared/',
  'features/slot-workspace/',
  'features/family-workspace/',
];

const THIN_ROUTE_SKIP = new Set([
  'app/_layout.tsx',
  'app/index.tsx',
  'app/prs.tsx',
  'app/(tabs)/_layout.tsx',
]);

const TYPESCRIPT_SOURCE = /\.tsx?$/;

function walk(dir, files = [], source = TYPESCRIPT_SOURCE) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, files, source);
      continue;
    }
    if (!source.test(entry.name)) continue;
    files.push(full);
  }
  return files;
}

function inWorkspaceScope(rel) {
  return WORKSPACE_PREFIXES.some((prefix) => rel.startsWith(prefix));
}

function isMigratedThinRoute(rel) {
  if (!rel.startsWith('app/') || !rel.endsWith('.tsx')) return false;
  if (THIN_ROUTE_SKIP.has(rel)) return false;
  if (rel.includes('(tabs)/')) return false;
  return true;
}

function isTabRoute(rel) {
  if (!rel.startsWith('app/(tabs)/') || !rel.endsWith('.tsx')) return false;
  if (THIN_ROUTE_SKIP.has(rel)) return false;
  return true;
}

function isPanelFile(rel) {
  return rel.includes('/components/') && rel.endsWith('-panels.tsx');
}

function thresholdFor(rel, scope, frozenCap) {
  if (scope === 'all' && isMigratedThinRoute(rel)) {
    return { limit: THRESHOLDS.appRoute, kind: 'route', blocking: true };
  }
  if (scope === 'all' && isTabRoute(rel)) {
    return {
      limit: THRESHOLDS.tabRoute,
      frozenCap,
      kind: 'tab-route',
      blocking: true,
    };
  }
  if (scope === 'workspace' && (rel.startsWith('app/slot/') || rel.startsWith('app/family/'))) {
    return { limit: THRESHOLDS.appRoute, kind: 'route', blocking: true };
  }
  if (rel.endsWith('Screen.tsx') && rel.startsWith('features/')) {
    return { limit: THRESHOLDS.screen, kind: 'screen', blocking: true };
  }
  if (rel.includes('/use-') && rel.endsWith('-controller.ts')) {
    return { limit: THRESHOLDS.controller, kind: 'controller', blocking: true };
  }
  if (isPanelFile(rel)) {
    return scope === 'all'
      ? {
          limit: THRESHOLDS.component,
          frozenCap,
          kind: 'panel',
          blocking: true,
        }
      : null;
  }
  if (rel.startsWith('features/workspace-shared/')) {
    return { limit: THRESHOLDS.sharedModule, kind: 'shared', blocking: true };
  }
  return null;
}

export function loadFrozenCaps(baselinePath = DEFAULT_BASELINE_PATH) {
  if (!existsSync(baselinePath)) return new Map();
  return parseBaseline(readFileSync(baselinePath, 'utf8'), baselinePath);
}

export function evaluateCompanionStructure({
  companionSrcDir = DEFAULT_COMPANION_SRC,
  scope = 'all',
  frozenCaps = new Map(),
  repoPrefix = 'apps/companion/src',
} = {}) {
  const violations = [];
  const warnings = [];
  for (const file of walk(companionSrcDir)) {
    const rel = path.relative(companionSrcDir, file).split(path.sep).join('/');
    if (scope === 'workspace' && !inWorkspaceScope(rel)) continue;

    const repoRel = `${repoPrefix}/${rel}`;
    const frozenCap = frozenCaps.get(repoRel);
    const rule = thresholdFor(rel, scope, frozenCap);
    if (!rule) continue;

    const lines = countLines(readFileSync(file, 'utf8'));
    const effectiveBlockingLimit =
      typeof rule.frozenCap === 'number' && rule.frozenCap > rule.limit
        ? rule.frozenCap
        : rule.limit;

    if (lines > effectiveBlockingLimit) {
      const entry = {
        file: rel,
        lines,
        limit: effectiveBlockingLimit,
        targetLimit: rule.limit,
        kind: rule.kind,
        frozen: effectiveBlockingLimit !== rule.limit,
      };
      if (rule.blocking) violations.push(entry);
      else warnings.push(entry);
    } else if (lines > rule.limit) {
      warnings.push({
        file: rel,
        lines,
        limit: rule.limit,
        frozenCap: effectiveBlockingLimit,
        kind: rule.kind,
      });
    }
  }
  return { violations, warnings };
}

/** Bottom sheets go through the one `<BottomSheet>` primitive; `<Modal>` is allowlisted. */
export function evaluateCompanionSheets(companionSrcDir = DEFAULT_COMPANION_SRC) {
  return walk(companionSrcDir).flatMap((file) =>
    findFakeSheets(
      path.relative(companionSrcDir, file).split(path.sep).join('/'),
      readFileSync(file, 'utf8'),
    ),
  );
}

/** Notices and choices go through lib/feedback; React Native's unthemed `Alert` is not used. */
export function evaluateCompanionAlerts(companionSrcDir = DEFAULT_COMPANION_SRC) {
  return walk(companionSrcDir, [], ALERT_GUARD_SOURCE).flatMap((file) =>
    findNativeAlerts(
      path.relative(companionSrcDir, file).split(path.sep).join('/'),
      readFileSync(file, 'utf8'),
    ),
  );
}

function stringArg(argv, name) {
  const idx = argv.indexOf(`--${name}`);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

export function runCli(argv = process.argv.slice(2)) {
  const args = new Set(argv);
  const strict = args.has('--strict');
  const scope = stringArg(argv, 'scope') ?? 'all';
  const companionSrcDir = path.resolve(stringArg(argv, 'root') ?? DEFAULT_COMPANION_SRC);
  const baselinePath = path.resolve(stringArg(argv, 'baseline') ?? DEFAULT_BASELINE_PATH);
  const frozenCaps = loadFrozenCaps(baselinePath);

  const { violations, warnings } = evaluateCompanionStructure({
    companionSrcDir,
    scope,
    frozenCaps,
  });

  for (const w of warnings) {
    const suffix = w.frozenCap
      ? ` (target ${w.limit}, frozen cap ${w.frozenCap})`
      : ` (limit ${w.limit})`;
    console.log(`WARN [${w.kind}] ${w.file}: ${w.lines} lines${suffix}`);
  }

  const fakeSheets = scope === 'all' ? evaluateCompanionSheets(companionSrcDir) : [];
  const nativeAlerts = scope === 'all' ? evaluateCompanionAlerts(companionSrcDir) : [];
  if (violations.length === 0 && fakeSheets.length === 0 && nativeAlerts.length === 0) {
    console.log(`companion structure (${scope}${strict ? ', strict' : ''}): ok`);
    return 0;
  }

  for (const v of violations) {
    const suffix = v.frozen
      ? ` (frozen legacy cap ${v.limit}, target ${v.targetLimit})`
      : ` (limit ${v.limit})`;
    console.log(`FAIL [${v.kind}] ${v.file}: ${v.lines} lines${suffix}`);
  }

  for (const v of fakeSheets) {
    console.log(`FAIL [bottom-sheet] ${v.file}:${v.line}: ${v.message}`);
  }

  for (const v of nativeAlerts) {
    console.log(`FAIL [native-alert] ${v.file}:${v.line}: ${v.message}`);
  }

  return strict ? 1 : 0;
}

if (isMainModule(import.meta.url)) {
  process.exit(runCli());
}
