import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';

export const VIEW_FIELD_CREATORS = new Set([
  'viewTextField',
  'viewChoiceField',
  'viewListField',
  'viewToggleField',
  'viewNullableTextField',
  'viewIntegerField',
  'viewToggleMapField',
  'viewToggleOverrideField',
  'viewScopedIntegerField',
  'viewStringField',
  'viewSetField',
]);

export function walkTypeScriptFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTypeScriptFiles(full, out);
    else if (/\.(?:ts|tsx)$/.test(entry.name) && !/\.(?:test|spec)\.(?:ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

export function parseSource(filePath) {
  const text = readFileSync(filePath, 'utf8');
  const kind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, kind);
}

export function collectLocalStringConstants(sourceFile) {
  const constants = new Map();
  function visit(node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isStringLiteralLike(node.initializer)
    ) {
      constants.set(node.name.text, node.initializer.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return constants;
}

export function resolveStringExpression(expr, constants) {
  if (!expr) return null;
  if (ts.isStringLiteralLike(expr)) return expr.text;
  if (ts.isIdentifier(expr) && constants.has(expr.text)) return constants.get(expr.text);
  if (
    ts.isAsExpression(expr) ||
    ts.isSatisfiesExpression(expr) ||
    ts.isParenthesizedExpression(expr)
  ) {
    return resolveStringExpression(expr.expression, constants);
  }
  return null;
}

function concatStringLiterals(expr) {
  if (!expr) return null;
  if (ts.isStringLiteralLike(expr)) return expr.text;
  if (ts.isParenthesizedExpression(expr)) return concatStringLiterals(expr.expression);
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = concatStringLiterals(expr.left);
    const right = concatStringLiterals(expr.right);
    if (left !== null && right !== null) return left + right;
  }
  return null;
}

export function collectStringTokensFromExpression(expr, target) {
  if (!expr) return;
  if (ts.isStringLiteralLike(expr)) {
    target.add(expr.text);
    return;
  }
  if (
    ts.isAsExpression(expr) ||
    ts.isSatisfiesExpression(expr) ||
    ts.isParenthesizedExpression(expr)
  ) {
    collectStringTokensFromExpression(expr.expression, target);
    return;
  }
  if (ts.isArrayLiteralExpression(expr)) {
    for (const element of expr.elements) collectStringTokensFromExpression(element, target);
    return;
  }
  if (ts.isSpreadElement(expr)) {
    collectStringTokensFromExpression(expr.expression, target);
    return;
  }
  if (ts.isNewExpression(expr) && expr.arguments?.[0]) {
    collectStringTokensFromExpression(expr.arguments[0], target);
    return;
  }
  if (
    ts.isCallExpression(expr) &&
    ts.isPropertyAccessExpression(expr.expression) &&
    expr.expression.name.text === 'split' &&
    expr.arguments[0] &&
    ts.isStringLiteralLike(expr.arguments[0]) &&
    expr.arguments[0].text === ' '
  ) {
    const joined = concatStringLiterals(expr.expression.expression);
    if (joined !== null) {
      for (const token of joined.split(' ').filter(Boolean)) target.add(token);
    }
  }
}

export function findVariableInitializer(sourceFile, name) {
  let found = null;
  function visit(node) {
    if (found) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
      found = node.initializer ?? null;
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return found;
}

function extractFieldKeysFromFile(filePath, target) {
  if (!existsSync(filePath)) return;
  const sf = parseSource(filePath);
  const constants = collectLocalStringConstants(sf);
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      VIEW_FIELD_CREATORS.has(node.expression.text)
    ) {
      const first = resolveStringExpression(node.arguments[0], constants);
      if (first) target.add(first);
      if (node.expression.text === 'viewScopedIntegerField') {
        const second = resolveStringExpression(node.arguments[1], constants);
        if (second) target.add(second);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
}

export function loadProtocolSchemaFromSource(repoRoot) {
  const surfacesDir = path.join(repoRoot, 'packages/protocol/src/surfaces');
  const schemaFile = existsSync(path.join(surfacesDir, 'view-links-schema.ts'))
    ? path.join(surfacesDir, 'view-links-schema.ts')
    : path.join(surfacesDir, 'view-links.ts');
  const schemaSf = parseSource(schemaFile);

  const routes = new Set();
  const routesInit =
    findVariableInitializer(schemaSf, 'CANONICAL_VIEW_ROUTES') ??
    findVariableInitializer(schemaSf, 'routes');
  collectStringTokensFromExpression(routesInit, routes);

  const privateParams = new Set();
  collectStringTokensFromExpression(
    findVariableInitializer(schemaSf, 'PRIVATE_VIEW_QUERY_PARAMETERS'),
    privateParams,
  );

  const queryParams = new Set();
  collectStringTokensFromExpression(
    findVariableInitializer(schemaSf, 'ARTIFACT_BROWSER_PARAMS'),
    queryParams,
  );
  collectStringTokensFromExpression(
    findVariableInitializer(schemaSf, 'VIEW_QUERY_PARAMETERS'),
    queryParams,
  );

  const viewStatePath = path.join(surfacesDir, 'view-state.ts');
  if (existsSync(viewStatePath)) {
    const viewStateSf = parseSource(viewStatePath);
    collectStringTokensFromExpression(
      findVariableInitializer(viewStateSf, 'VIEW_STATE_PARAMETERS'),
      queryParams,
    );
  }
  extractFieldKeysFromFile(path.join(surfacesDir, 'eval-view-state.ts'), queryParams);
  extractFieldKeysFromFile(path.join(surfacesDir, 'run-view-state.ts'), queryParams);

  return { routes, queryParams, privateParams };
}

export function extractValidShellRoutes(repoRoot) {
  const routingFile = path.join(repoRoot, 'apps/command-center/ui/src/utils/app-shell-routing.ts');
  if (!existsSync(routingFile)) return null;
  const sf = parseSource(routingFile);
  const routes = new Set();
  collectStringTokensFromExpression(findVariableInitializer(sf, 'VALID_SHELL_ROUTES'), routes);
  return routes;
}
