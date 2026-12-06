#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { isMainModule } from './lib/step-timing.mjs';
import {
  compareStrings,
  DEFAULT_REPO_ROOT,
  scriptKindFor,
  stringArg,
  ts,
  walkSourceFiles,
} from './lib/ts-ast-utils.mjs';

export const BASELINE_VERSION = 1;
export const DEFAULT_BASELINE_RELATIVE_PATH = 'scripts/quality/layer-boundaries-baseline.json';
const BROWSER_GLOBALS = new Set(['window', 'globalThis', 'self']);

export const RULES = {
  GATEWAY_DOMAIN_NO_METHODS: 'gateway-domain-no-methods-import',
  COMPANION_ROUTE_NO_ASYNC_STORAGE: 'companion-route-no-async-storage',
  CC_COMPONENT_NO_BROWSER_GLOBALS: 'cc-component-no-direct-browser-globals',
  PROTOCOL_PURE: 'protocol-pure-no-ui-or-services',
};

const HARD_FAIL_RULES = new Set([RULES.PROTOCOL_PURE]);
const SCOPE_DIRS = [
  'services/gateway/src/dispatch',
  'services/gateway/src/machine-parking',
  'services/gateway/src/prepare',
  'services/gateway/src/run-engine',
  'services/gateway/src/runtime-capabilities',
  'apps/companion/src/app',
  'apps/command-center/ui/src/components',
  'packages/protocol/src',
];
const PROTOCOL_FORBIDDEN_PKGS = [
  'react',
  'react-native',
  'lit',
  'expo',
  '@farmslot/gateway',
  '@farmslot/node',
  '@farmslot/command-center',
  '@farmslot/command-center-ui',
  '@farmslot/mobile',
];
const NON_VALUE_NAME_KINDS = new Set([
  ts.SyntaxKind.VariableDeclaration,
  ts.SyntaxKind.Parameter,
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.FunctionExpression,
  ts.SyntaxKind.ClassDeclaration,
  ts.SyntaxKind.ClassExpression,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.PropertyDeclaration,
  ts.SyntaxKind.GetAccessor,
  ts.SyntaxKind.SetAccessor,
  ts.SyntaxKind.PropertySignature,
  ts.SyntaxKind.MethodSignature,
  ts.SyntaxKind.InterfaceDeclaration,
  ts.SyntaxKind.TypeAliasDeclaration,
  ts.SyntaxKind.EnumDeclaration,
  ts.SyntaxKind.EnumMember,
  ts.SyntaxKind.TypeParameter,
  ts.SyntaxKind.ImportClause,
  ts.SyntaxKind.NamespaceImport,
  ts.SyntaxKind.ImportSpecifier,
  ts.SyntaxKind.ExportSpecifier,
  ts.SyntaxKind.PropertyAssignment,
  ts.SyntaxKind.BindingElement,
]);

const strLit = (n) =>
  n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : null;

function unwrap(node) {
  let cur = node;
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

function extractModuleSpecifiers(sourceFile) {
  const specs = [];
  const visit = (node) => {
    let text = null;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      text = strLit(node.moduleSpecifier);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      text = strLit(node.moduleReference.expression);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      text = strLit(node.argument.literal);
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const isDyn = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isReq = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if (isDyn || isReq) text = strLit(node.arguments[0]);
    }
    if (text !== null) specs.push({ specifier: text, node });
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specs;
}

function resolveRelativePosix(fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  return path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
}

function matchesPrefix(value, prefix) {
  return value === prefix || value.startsWith(`${prefix}/`);
}

function targetsGatewayMethods(file, specifier) {
  const candidate = resolveRelativePosix(file, specifier) ?? specifier;
  return (
    matchesPrefix(candidate, 'services/gateway/src/methods') ||
    matchesPrefix(specifier, '@farmslot/gateway/src/methods') ||
    matchesPrefix(specifier, '@farmslot/gateway/methods')
  );
}

const isAsyncStorageImport = (spec) =>
  matchesPrefix(spec, '@react-native-async-storage/async-storage');

function isForbiddenProtocolImport(file, spec) {
  if (spec.startsWith('expo-') || spec.startsWith('apps/') || spec.startsWith('services/')) {
    return true;
  }
  if (PROTOCOL_FORBIDDEN_PKGS.some((pkg) => matchesPrefix(spec, pkg))) return true;
  const resolved = resolveRelativePosix(file, spec);
  return Boolean(resolved && (resolved.startsWith('apps/') || resolved.startsWith('services/')));
}

function isBrowserGlobal(node) {
  const inner = unwrap(node);
  return Boolean(inner && ts.isIdentifier(inner) && BROWSER_GLOBALS.has(inner.text));
}

function propAccessName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node)) return strLit(node.argumentExpression);
  return null;
}

function isLocationHashTarget(node) {
  const inner = unwrap(node);
  if (!inner || propAccessName(inner) !== 'hash') return false;
  const target = unwrap(inner.expression);
  if (!target) return false;
  if (ts.isIdentifier(target) && target.text === 'location') return true;
  return propAccessName(target) === 'location' && isBrowserGlobal(target.expression);
}

function isStandaloneValueIdentifier(node) {
  const parent = node.parent;
  if (!parent) return true;
  if (ts.isTypeOfExpression(parent)) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isLabeledStatement(parent) && parent.label === node) return false;
  if (ts.isTypeReferenceNode(parent) && parent.typeName === node) return false;
  if (ts.isQualifiedName(parent) && parent.right === node) return false;
  return !(
    NON_VALUE_NAME_KINDS.has(parent.kind) &&
    (parent.name === node || parent.propertyName === node)
  );
}

export function scanFileForBoundaryViolations(file, source) {
  const isGatewayDomain =
    file.startsWith('services/gateway/src/dispatch/') ||
    file.startsWith('services/gateway/src/machine-parking/') ||
    file.startsWith('services/gateway/src/prepare/') ||
    file.startsWith('services/gateway/src/run-engine/') ||
    file.startsWith('services/gateway/src/runtime-capabilities/');
  const isCompanionRoute = file.startsWith('apps/companion/src/app/');
  const isCcComponent = file.startsWith('apps/command-center/ui/src/components/');
  const isProtocol = file.startsWith('packages/protocol/src/');
  if (!isGatewayDomain && !isCompanionRoute && !isCcComponent && !isProtocol) return [];
  if (isGatewayDomain && !source.includes('methods')) return [];
  if (isCompanionRoute && !source.includes('async-storage')) return [];
  if (isCcComponent && !source.includes('localStorage') && !source.includes('hash')) return [];

  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    isCcComponent,
    scriptKindFor(file),
  );
  const findings = [];
  const add = (rule, node, detail) => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    findings.push({ rule, file, line, detail });
  };

  if (isGatewayDomain || isCompanionRoute || isProtocol) {
    for (const { specifier, node } of extractModuleSpecifiers(sf)) {
      if (isGatewayDomain && targetsGatewayMethods(file, specifier)) {
        add(RULES.GATEWAY_DOMAIN_NO_METHODS, node, specifier);
      }
      if (isCompanionRoute && isAsyncStorageImport(specifier)) {
        add(RULES.COMPANION_ROUTE_NO_ASYNC_STORAGE, node, specifier);
      }
      if (isProtocol && isForbiddenProtocolImport(file, specifier)) {
        add(RULES.PROTOCOL_PURE, node, specifier);
      }
    }
  }

  if (isCcComponent) {
    const visit = (node) => {
      if (propAccessName(node) === 'localStorage' && isBrowserGlobal(node.expression)) {
        add(RULES.CC_COMPONENT_NO_BROWSER_GLOBALS, node, 'localStorage');
      } else if (
        ts.isIdentifier(node) &&
        node.text === 'localStorage' &&
        isStandaloneValueIdentifier(node)
      ) {
        add(RULES.CC_COMPONENT_NO_BROWSER_GLOBALS, node, 'localStorage');
      } else if (
        ts.isVariableDeclaration(node) &&
        ts.isObjectBindingPattern(node.name) &&
        isBrowserGlobal(node.initializer)
      ) {
        for (const el of node.name.elements) {
          const prop = el.propertyName ?? el.name;
          if (
            (ts.isIdentifier(prop) && prop.text === 'localStorage') ||
            strLit(prop) === 'localStorage'
          ) {
            add(RULES.CC_COMPONENT_NO_BROWSER_GLOBALS, el, 'localStorage');
          }
        }
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
        isLocationHashTarget(node.left)
      ) {
        add(RULES.CC_COMPONENT_NO_BROWSER_GLOBALS, node, 'location.hash=');
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return findings;
}

export function scanRepository(repoRoot = DEFAULT_REPO_ROOT) {
  const files = SCOPE_DIRS.flatMap((dir) =>
    walkSourceFiles(path.join(repoRoot, dir), repoRoot),
  ).sort(compareStrings);
  const findings = files.flatMap((file) =>
    scanFileForBoundaryViolations(file, readFileSync(path.join(repoRoot, file), 'utf8')),
  );
  return { files, findings };
}

export function summarizeViolations(findings) {
  const grouped = new Map();
  for (const finding of findings) {
    const key = `${finding.rule}:${finding.file}:${finding.detail}`;
    const bucket = grouped.get(key) ?? { ...finding, key, lines: [] };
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
    if (!HARD_FAIL_RULES.has(item.rule)) entries[item.key] = item.count;
  }
  return { version: BASELINE_VERSION, entries };
}

export function parseBaseline(raw, baselinePath) {
  const parsed = JSON.parse(raw);
  if (
    parsed?.version !== BASELINE_VERSION ||
    typeof parsed.entries !== 'object' ||
    !parsed.entries
  ) {
    throw new Error(`Unsupported layer-boundaries baseline schema at ${baselinePath}.`);
  }
  const map = new Map();
  for (const [key, count] of Object.entries(parsed.entries)) {
    const rule = key.split(':', 1)[0];
    if (HARD_FAIL_RULES.has(rule)) {
      throw new Error(
        `Rule ${rule} does not allow baseline exemptions (${key} in ${baselinePath}).`,
      );
    }
    if (typeof count !== 'number' || !Number.isInteger(count) || count <= 0) {
      throw new Error(`Invalid baseline count for ${key} in ${baselinePath}`);
    }
    map.set(key, count);
  }
  return map;
}

export function evaluateViolations(summary, baselineMap) {
  const currentMap = new Map(summary.map((entry) => [entry.key, entry]));
  const hardFailures = [];
  const additions = [];
  const shrunk = [];
  const stale = [];
  for (const entry of summary) {
    if (HARD_FAIL_RULES.has(entry.rule)) {
      hardFailures.push(entry);
      continue;
    }
    const allowed = baselineMap.get(entry.key) ?? 0;
    if (entry.count > allowed) additions.push({ ...entry, allowed, delta: entry.count - allowed });
    else if (entry.count < allowed)
      shrunk.push({ ...entry, allowed, saved: allowed - entry.count });
  }
  for (const [key, allowed] of baselineMap.entries()) {
    if (!currentMap.has(key)) stale.push({ key, allowed });
  }
  const byKey = (a, b) => compareStrings(a.key, b.key);
  return {
    hardFailures: hardFailures.sort(byKey),
    additions: additions.sort(byKey),
    shrunk: shrunk.sort(byKey),
    stale: stale.sort(byKey),
  };
}

export function runCli(argv = process.argv.slice(2)) {
  const repoRoot = path.resolve(stringArg(argv, 'root') ?? DEFAULT_REPO_ROOT);
  const baselinePath = path.resolve(
    repoRoot,
    stringArg(argv, 'baseline') ?? DEFAULT_BASELINE_RELATIVE_PATH,
  );
  const baselineRel = path.relative(repoRoot, baselinePath).split(path.sep).join('/');
  const writeBaseline = argv.includes('--write-baseline') || argv.includes('--update-baseline');
  const strictStale = argv.includes('--strict-stale');
  const { files, findings } = scanRepository(repoRoot);
  const summary = summarizeViolations(findings);

  if (writeBaseline) {
    const hard = summary.filter((entry) => HARD_FAIL_RULES.has(entry.rule));
    if (hard.length > 0) {
      console.error(
        `[layer-boundaries] Refusing to baseline ${hard.length} hard-fail violation(s):`,
      );
      for (const item of hard)
        console.error(`  HARD ${item.key} [${item.lines.map((l) => `L${l}`).join(', ')}]`);
      return 1;
    }
    const obj = buildBaselineObject(summary);
    writeFileSync(baselinePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
    console.log(
      `[layer-boundaries] Updated ${baselineRel} (${findings.length} frozen legacy occurrence(s) across ${Object.keys(obj.entries).length} entries; ${files.length} files scanned).`,
    );
    return 0;
  }

  if (!existsSync(baselinePath)) {
    console.error(
      `[layer-boundaries] Missing baseline at ${baselineRel}. Run: node scripts/quality/check-layer-boundaries.mjs --write-baseline`,
    );
    return 1;
  }

  const { hardFailures, additions, shrunk, stale } = evaluateViolations(
    summary,
    parseBaseline(readFileSync(baselinePath, 'utf8'), baselineRel),
  );
  if (hardFailures.length > 0 || additions.length > 0) {
    console.error(
      `[layer-boundaries] Architectural boundary guard failed (${hardFailures.length} hard-fail, ${additions.length} new/grown violation(s)).`,
    );
    for (const item of hardFailures)
      console.error(
        `  HARD ${item.key} (0 allowed) [${item.lines.map((l) => `L${l}`).join(', ')}]`,
      );
    for (const item of additions.slice(0, 100)) {
      console.error(
        `  NEW  ${item.key}: count ${item.count} > baseline ${item.allowed} (+${item.delta}) [${item.lines.map((l) => `L${l}`).join(', ')}]`,
      );
    }
    if (additions.length > 100) console.error(`  ...and ${additions.length - 100} more.`);
    console.error(
      '[layer-boundaries] Action: invert the dependency, route through a storage/URL-state helper, or keep packages/protocol pure.',
    );
    return 1;
  }

  const staleCount = stale.length + shrunk.length;
  if (staleCount > 0) {
    console.warn(
      `[layer-boundaries] Ratchet notice: ${stale.length} stale and ${shrunk.length} shrunk entries can be tightened with --write-baseline.`,
    );
    for (const item of stale.slice(0, 20))
      console.warn(`  stale:  ${item.key} (was ${item.allowed})`);
    for (const item of shrunk.slice(0, 20))
      console.warn(`  shrunk: ${item.key} (${item.allowed} -> ${item.count})`);
    if (strictStale) return 1;
  }

  console.log(
    `[layer-boundaries] Guard passed (${findings.length} frozen legacy occurrence(s) across ${files.length} files, 0 new, 0 protocol violations).`,
  );
  return 0;
}

if (isMainModule(import.meta.url)) process.exit(runCli());
