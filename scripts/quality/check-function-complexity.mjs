#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { isMainModule } from './lib/step-timing.mjs';
import {
  compareStrings,
  DEFAULT_REPO_ROOT,
  discoverProductionRoots,
  numberArg,
  scriptKindFor,
  stringArg,
  ts,
  walkSourceFiles,
} from './lib/ts-ast-utils.mjs';

export const BASELINE_VERSION = 1;
export const DEFAULT_MAX_LINES = 120;
export const DEFAULT_MAX_COMPLEXITY = 25;
export const DEFAULT_BASELINE_RELATIVE_PATH = 'scripts/quality/function-complexity-baseline.json';

const IGNORED_RELATIVE_PREFIXES = ['apps/command-center/ui/src/dev/'];

function isFunctionLikeWithBody(node) {
  if (!node.body) return false;
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node)
  );
}

function propertyNameText(nameNode) {
  if (!nameNode) return null;
  if (ts.isIdentifier(nameNode) || ts.isPrivateIdentifier(nameNode)) return nameNode.text;
  if (ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) return nameNode.text;
  return null;
}

function expressionPathText(node) {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) {
    const left = expressionPathText(node.expression);
    return left ? `${left}.${node.name.text}` : node.name.text;
  }
  return null;
}

function inferCallCallbackName(callExpr, node) {
  const callee = expressionPathText(callExpr.expression);
  if (!callee) return null;
  const firstArg = callExpr.arguments[0];
  if (
    firstArg &&
    firstArg !== node &&
    (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg)) &&
    firstArg.text.length > 0 &&
    firstArg.text.length <= 40 &&
    !/[\r\n]/.test(firstArg.text)
  ) {
    return `cb:${callee}(${firstArg.text})`;
  }
  return `cb:${callee}`;
}

function inferFunctionLocalName(node, parent, anonCounter) {
  if (ts.isConstructorDeclaration(node)) return 'constructor';
  if (ts.isGetAccessorDeclaration(node)) {
    return `get:${propertyNameText(node.name) ?? '<computed>'}`;
  }
  if (ts.isSetAccessorDeclaration(node)) {
    return `set:${propertyNameText(node.name) ?? '<computed>'}`;
  }
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) {
    return propertyNameText(node.name) ?? `<anon:${anonCounter()}>`;
  }
  if (ts.isFunctionExpression(node) && node.name) return node.name.text;
  if (parent) {
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
    if (ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) {
      const prop = propertyNameText(parent.name);
      if (prop) return prop;
    }
    if (
      ts.isBinaryExpression(parent) &&
      parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      parent.right === node
    ) {
      const lhs = expressionPathText(parent.left);
      if (lhs) return lhs;
    }
    if (ts.isCallExpression(parent) && parent.arguments.includes(node)) {
      const cbName = inferCallCallbackName(parent, node);
      if (cbName) return cbName;
    }
    if (ts.isExportAssignment(parent)) return 'export-default';
    if (ts.isReturnStatement(parent)) return 'return';
  }
  return `<anon:${anonCounter()}>`;
}

function isDecisionNode(node) {
  if (
    ts.isIfStatement(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node) ||
    ts.isCaseClause(node) ||
    ts.isCatchClause(node) ||
    ts.isConditionalExpression(node)
  ) {
    return true;
  }
  if (ts.isBinaryExpression(node)) {
    const kind = node.operatorToken.kind;
    return (
      kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      kind === ts.SyntaxKind.BarBarToken ||
      kind === ts.SyntaxKind.QuestionQuestionToken
    );
  }
  return false;
}

function measureCyclomaticComplexity(body) {
  if (isFunctionLikeWithBody(body)) return 1;
  let complexity = 1;
  const walk = (node) => {
    if (isFunctionLikeWithBody(node)) return;
    if (isDecisionNode(node)) complexity += 1;
    ts.forEachChild(node, walk);
  };
  if (isDecisionNode(body)) complexity += 1;
  ts.forEachChild(body, walk);
  return complexity;
}

export function scanSourceForFunctionMetrics(file, source) {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, scriptKindFor(file));
  const results = [];
  const nameCounts = new Map();
  const scopeStack = [];
  const anonCounters = [0];

  function visit(node, parent) {
    if ((ts.isClassDeclaration(node) || ts.isClassExpression(node)) && node.name) {
      scopeStack.push(node.name.text);
      anonCounters.push(0);
      ts.forEachChild(node, (child) => visit(child, node));
      anonCounters.pop();
      scopeStack.pop();
      return;
    }

    if (isFunctionLikeWithBody(node)) {
      const localName = inferFunctionLocalName(
        node,
        parent,
        () => ++anonCounters[anonCounters.length - 1],
      );
      const scopedName = scopeStack.length > 0 ? `${scopeStack.join('.')}.${localName}` : localName;
      const seen = (nameCounts.get(scopedName) ?? 0) + 1;
      nameCounts.set(scopedName, seen);
      const qualifiedName = seen === 1 ? scopedName : `${scopedName}#${seen}`;
      const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
      const lines = endLine - startLine + 1;
      const complexity = measureCyclomaticComplexity(node.body);

      results.push({
        key: `${file}::${qualifiedName}`,
        file,
        name: qualifiedName,
        startLine,
        endLine,
        lines,
        complexity,
      });

      scopeStack.push(localName);
      anonCounters.push(0);
      ts.forEachChild(node, (child) => visit(child, node));
      anonCounters.pop();
      scopeStack.pop();
      return;
    }

    ts.forEachChild(node, (child) => visit(child, node));
  }

  visit(sf, null);
  return results;
}

const DECISION_TOKEN_PATTERN = /\b(?:if|for|while|do|case|catch)\b|&&|\|\||\?\?|\?/g;

function mayExceedThresholds(source, maxLines, maxComplexity) {
  let newlines = 0;
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) {
      newlines += 1;
      if (newlines >= maxLines) return true;
    }
  }
  DECISION_TOKEN_PATTERN.lastIndex = 0;
  let hits = 0;
  while (DECISION_TOKEN_PATTERN.exec(source) !== null) {
    hits += 1;
    if (hits >= maxComplexity) return true;
  }
  return false;
}

export function scanRepository(
  repoRoot = DEFAULT_REPO_ROOT,
  { maxLines = DEFAULT_MAX_LINES, maxComplexity = DEFAULT_MAX_COMPLEXITY } = {},
) {
  const roots = discoverProductionRoots(repoRoot);
  const files = roots
    .flatMap((root) =>
      walkSourceFiles(path.join(repoRoot, root), repoRoot, {
        ignoredRelativePrefixes: IGNORED_RELATIVE_PREFIXES,
      }),
    )
    .sort(compareStrings);
  const violations = [];
  let scannedFiles = 0;

  for (const file of files) {
    const source = readFileSync(path.join(repoRoot, file), 'utf8');
    if (!mayExceedThresholds(source, maxLines, maxComplexity)) continue;
    scannedFiles += 1;
    for (const fn of scanSourceForFunctionMetrics(file, source)) {
      if (fn.lines > maxLines || fn.complexity > maxComplexity) {
        violations.push(fn);
      }
    }
  }
  violations.sort((a, b) => compareStrings(a.key, b.key));
  return { roots, files, scannedFiles, violations };
}

export function buildBaselineObject(
  violations,
  { maxLines = DEFAULT_MAX_LINES, maxComplexity = DEFAULT_MAX_COMPLEXITY } = {},
) {
  const entries = {};
  for (const item of [...violations].sort((a, b) => compareStrings(a.key, b.key))) {
    entries[item.key] = { lines: item.lines, complexity: item.complexity };
  }
  return {
    version: BASELINE_VERSION,
    thresholds: { maxLines, maxComplexity },
    entries,
  };
}

export function parseBaseline(raw, baselinePath, { expectedMaxLines, expectedMaxComplexity } = {}) {
  const parsed = JSON.parse(raw);
  if (
    parsed?.version !== BASELINE_VERSION ||
    !parsed.thresholds ||
    !Number.isInteger(parsed.thresholds.maxLines) ||
    !Number.isInteger(parsed.thresholds.maxComplexity) ||
    typeof parsed.entries !== 'object' ||
    !parsed.entries
  ) {
    throw new Error(`Unsupported function-complexity baseline schema at ${baselinePath}.`);
  }
  if (
    (expectedMaxLines !== undefined && parsed.thresholds.maxLines !== expectedMaxLines) ||
    (expectedMaxComplexity !== undefined &&
      parsed.thresholds.maxComplexity !== expectedMaxComplexity)
  ) {
    throw new Error(
      `Function complexity baseline at ${baselinePath} recorded thresholds (${parsed.thresholds.maxLines} LOC, ${parsed.thresholds.maxComplexity} CC), but check ran with (${expectedMaxLines} LOC, ${expectedMaxComplexity} CC).`,
    );
  }
  const map = new Map();
  for (const [key, val] of Object.entries(parsed.entries)) {
    if (
      !val ||
      typeof val !== 'object' ||
      !Number.isInteger(val.lines) ||
      val.lines <= 0 ||
      !Number.isInteger(val.complexity) ||
      val.complexity <= 0
    ) {
      throw new Error(`Invalid baseline entry for ${key} in ${baselinePath}`);
    }
    map.set(key, { lines: val.lines, complexity: val.complexity });
  }
  return map;
}

export function evaluateComplexity(violations, baselineMap) {
  const currentMap = new Map(violations.map((entry) => [entry.key, entry]));
  const newViolations = [];
  const grownViolations = [];
  const shrunkEntries = [];
  const staleEntries = [];

  for (const fn of violations) {
    const allowed = baselineMap.get(fn.key);
    if (!allowed) {
      newViolations.push(fn);
    } else if (fn.lines > allowed.lines || fn.complexity > allowed.complexity) {
      grownViolations.push({
        ...fn,
        baseLines: allowed.lines,
        baseComplexity: allowed.complexity,
        lineDelta: fn.lines - allowed.lines,
        complexityDelta: fn.complexity - allowed.complexity,
      });
    } else if (fn.lines < allowed.lines || fn.complexity < allowed.complexity) {
      shrunkEntries.push({
        ...fn,
        baseLines: allowed.lines,
        baseComplexity: allowed.complexity,
      });
    }
  }

  for (const [key, allowed] of baselineMap.entries()) {
    if (!currentMap.has(key)) {
      staleEntries.push({ key, ...allowed });
    }
  }

  const byKey = (a, b) => compareStrings(a.key, b.key);
  return {
    newViolations: newViolations.sort(byKey),
    grownViolations: grownViolations.sort(byKey),
    shrunkEntries: shrunkEntries.sort(byKey),
    staleEntries: staleEntries.sort(byKey),
    violationsCount: newViolations.length + grownViolations.length,
  };
}

export function runCli(argv = process.argv.slice(2)) {
  const repoRoot = path.resolve(stringArg(argv, 'root') ?? DEFAULT_REPO_ROOT);
  const baselinePath = path.resolve(
    repoRoot,
    stringArg(argv, 'baseline') ?? DEFAULT_BASELINE_RELATIVE_PATH,
  );
  const baselineRel = path.relative(repoRoot, baselinePath).split(path.sep).join('/');
  const maxLines = numberArg(argv, 'max-lines', DEFAULT_MAX_LINES);
  const maxComplexity = numberArg(argv, 'max-complexity', DEFAULT_MAX_COMPLEXITY);
  const writeBaseline = argv.includes('--write-baseline') || argv.includes('--update-baseline');
  const strictStale = argv.includes('--strict-stale');

  const { roots, files, violations } = scanRepository(repoRoot, {
    maxLines,
    maxComplexity,
  });

  if (writeBaseline) {
    const obj = buildBaselineObject(violations, { maxLines, maxComplexity });
    writeFileSync(baselinePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
    console.log(
      `[function-complexity] Updated ${baselineRel} (${violations.length} frozen legacy function(s) across ${files.length} files / ${roots.length} roots; caps: <=${maxLines} LOC, <=${maxComplexity} CC).`,
    );
    return 0;
  }

  if (!existsSync(baselinePath)) {
    console.error(
      `[function-complexity] Missing baseline at ${baselineRel}. Run: node scripts/quality/check-function-complexity.mjs --write-baseline`,
    );
    return 1;
  }

  const baselineMap = parseBaseline(readFileSync(baselinePath, 'utf8'), baselineRel, {
    expectedMaxLines: maxLines,
    expectedMaxComplexity: maxComplexity,
  });
  const report = evaluateComplexity(violations, baselineMap);

  if (report.violationsCount > 0) {
    console.error(
      `[function-complexity] Blocking function complexity ratchet failed (${report.newViolations.length} new, ${report.grownViolations.length} grown; caps: <=${maxLines} LOC, <=${maxComplexity} CC).`,
    );
    for (const fn of report.newViolations.slice(0, 60)) {
      console.error(`  NEW  ${fn.key} [L${fn.startLine}]: ${fn.lines} LOC, CC=${fn.complexity}`);
    }
    if (report.newViolations.length > 60) {
      console.error(`  ...and ${report.newViolations.length - 60} more new violation(s).`);
    }
    for (const fn of report.grownViolations.slice(0, 60)) {
      console.error(
        `  GREW ${fn.key} [L${fn.startLine}]: ${fn.lines} LOC (base ${fn.baseLines}), CC=${fn.complexity} (base ${fn.baseComplexity})`,
      );
    }
    if (report.grownViolations.length > 60) {
      console.error(`  ...and ${report.grownViolations.length - 60} more grown violation(s).`);
    }
    console.error(
      `[function-complexity] Action: decompose oversized or deeply branched functions into focused helpers (caps: <=${maxLines} LOC, <=${maxComplexity} CC) instead of bumping the baseline.`,
    );
    return 1;
  }

  const staleCount = report.staleEntries.length + report.shrunkEntries.length;
  if (staleCount > 0) {
    console.warn(
      `[function-complexity] Ratchet notice: ${report.staleEntries.length} stale and ${report.shrunkEntries.length} shrunk baseline entr${staleCount === 1 ? 'y' : 'ies'} can be tightened with --write-baseline.`,
    );
    for (const item of report.staleEntries.slice(0, 20)) {
      console.warn(`  stale:  ${item.key} (was ${item.lines} LOC, CC=${item.complexity})`);
    }
    for (const item of report.shrunkEntries.slice(0, 20)) {
      console.warn(
        `  shrunk: ${item.key} (${item.baseLines}->${item.lines} LOC, CC ${item.baseComplexity}->${item.complexity})`,
      );
    }
    if (strictStale) return 1;
  }

  console.log(
    `[function-complexity] Guard passed (${violations.length} frozen legacy function(s) across ${files.length} files / ${roots.length} roots, 0 new or grown; caps: <=${maxLines} LOC, <=${maxComplexity} CC).`,
  );
  return 0;
}

if (isMainModule(import.meta.url)) process.exit(runCli());
