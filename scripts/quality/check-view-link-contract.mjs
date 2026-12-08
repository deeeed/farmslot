#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import ts from 'typescript';

import { isMainModule } from './lib/step-timing.mjs';
import {
  collectLocalStringConstants,
  extractValidShellRoutes,
  loadProtocolSchemaFromSource,
  resolveStringExpression,
  VIEW_FIELD_CREATORS,
  walkTypeScriptFiles,
} from './lib/view-link-contract-ast.mjs';

export const APP_SOURCE_ROOTS = ['apps/command-center/ui/src', 'apps/companion/src'];
export const NON_SHAREABLE_SHELL_ROUTES = new Set(['onboarding', 'dev']);
export const STRICTLY_UNSHAREABLE_PARAMS = new Set([
  'connect',
  'token',
  'password',
  'code',
  'replay',
]);
export const APPROVED_RAW_NAVIGATION_FILES = new Set([
  'apps/command-center/ui/src/utils/url-state.ts',
  'apps/command-center/ui/src/utils/view-state.ts',
  'apps/command-center/ui/src/testing/fake-view-state.ts',
]);

const HASH_HELPER_RE =
  /\b(?:parseHashRoute|hashParams|getHashParam|findHashParam|withHashParam|buildHash|navigateHash|navigationHash)\b|location\.hash|hash\.replace\(['"]#['"]/;
const RELEVANT_FILE_RE =
  /location\.hash|\bhistory\b|\bURLSearchParams\b|\bview(?:Text|Choice|List|Toggle|NullableText|Integer|ToggleMap|ToggleOverride|ScopedInteger|String|Set)Field\b|\b(?:get|find|with)HashParam\b|\b(?:parseHashRoute|hashParams|buildHash|navigateHash|navigationHash)\b|\bparam\s*:|[?&][a-zA-Z][\w-]*=/;

function enclosingFunctionText(node, sourceFile) {
  let current = node.parent;
  while (current) {
    if (
      ts.isFunctionDeclaration(current) ||
      ts.isFunctionExpression(current) ||
      ts.isArrowFunction(current) ||
      ts.isMethodDeclaration(current)
    ) {
      return current.getText(sourceFile);
    }
    current = current.parent;
  }
  return sourceFile.text;
}

function isHashUrlSearchParamsWrite(node, sourceFile, fileOwnsHashState) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false;
  if (!['set', 'append'].includes(node.expression.name.text)) return false;
  if (node.expression.expression.getText(sourceFile).endsWith('.searchParams')) return false;
  if (!fileOwnsHashState) return false;
  const fnText = enclosingFunctionText(node, sourceFile);
  if (fnText.includes('/api/') && !HASH_HELPER_RE.test(fnText) && !fnText.includes('`#')) {
    return false;
  }
  return HASH_HELPER_RE.test(fnText) || fnText.includes('`#') || fnText.includes("'#");
}

function isRawNavigationMutation(node, sourceFile) {
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isPropertyAccessExpression(node.left) &&
    node.left.name.text === 'hash'
  ) {
    const leftText = node.left.getText(sourceFile);
    if (/(?:^|\.)location\.hash$/.test(leftText)) return leftText;
  }
  if (!ts.isCallExpression(node)) return null;
  if (
    ts.isPropertyAccessExpression(node.expression) &&
    (node.expression.name.text === 'pushState' || node.expression.name.text === 'replaceState')
  ) {
    const callee = node.expression.getText(sourceFile);
    if (/^(?:(?:window|globalThis)\.)?history\.(?:pushState|replaceState)$/.test(callee)) {
      return callee;
    }
  }
  if (node.arguments.length === 3 && ts.isElementAccessExpression(node.expression)) {
    const target = node.expression.expression.getText(sourceFile);
    if (target === 'history' || target === 'window.history' || target === 'globalThis.history') {
      return node.expression.getText(sourceFile);
    }
  }
  return null;
}

function inspectHashLiteral(node, sourceFile, onParam) {
  const text = node.text;
  if (!text.includes('=')) return;
  let parent = node.parent;
  let assignedHash = false;
  while (parent && !ts.isStatement(parent)) {
    if (
      ts.isBinaryExpression(parent) &&
      parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      /(?:^|\.)location\.hash$/.test(parent.left.getText(sourceFile))
    ) {
      assignedHash = true;
    }
    if (
      ts.isCallExpression(parent) &&
      ts.isIdentifier(parent.expression) &&
      ['navigateHash', 'navigationHash'].includes(parent.expression.text)
    ) {
      assignedHash = true;
    }
    parent = parent.parent;
  }
  const template = ts.isTemplateMiddle(node) || ts.isTemplateTail(node) ? node.parent.parent : null;
  const isHash =
    assignedHash ||
    text.startsWith('#') ||
    (template && ts.isTemplateExpression(template) && template.head.text.startsWith('#'));
  if (!isHash) return;
  for (const match of text.matchAll(/[?&]([a-zA-Z][\w-]*)=/g)) {
    onParam(match[1], 'hash-literal', node);
  }
}

function scanAppFile(filePath, repoRoot, onParam, onRawWrite) {
  const rel = path.relative(repoRoot, filePath).split(path.sep).join('/');
  const text = readFileSync(filePath, 'utf8');
  if (!rel.endsWith('url-state.ts') && !RELEVANT_FILE_RE.test(text)) return;
  const kind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, kind);
  const constants = collectLocalStringConstants(sf);
  const ownsHashState = rel.endsWith('url-state.ts') || HASH_HELPER_RE.test(text);

  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const reportParam = (key, source, node) => {
    if (key) onParam({ file: rel, line: lineOf(node), key, source });
  };

  function visit(node) {
    const rawMutation = isRawNavigationMutation(node, sf);
    if (rawMutation && !APPROVED_RAW_NAVIGATION_FILES.has(rel)) {
      onRawWrite({ file: rel, line: lineOf(node), expression: rawMutation });
    }
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression)) {
        const name = node.expression.text;
        if (VIEW_FIELD_CREATORS.has(name)) {
          reportParam(resolveStringExpression(node.arguments[0], constants), name, node);
          if (name === 'viewScopedIntegerField') {
            reportParam(resolveStringExpression(node.arguments[1], constants), name, node);
          }
        } else if (name === 'getHashParam') {
          reportParam(resolveStringExpression(node.arguments[0], constants), name, node);
        } else if (name === 'findHashParam' || name === 'withHashParam') {
          reportParam(resolveStringExpression(node.arguments[1], constants), name, node);
        }
      }
      if (isHashUrlSearchParamsWrite(node, sf, ownsHashState)) {
        reportParam(
          resolveStringExpression(node.arguments[0], constants),
          `URLSearchParams.${node.expression.name.text}`,
          node,
        );
      }
    }
    if (ts.isObjectLiteralExpression(node)) {
      let paramExpr = null;
      let looksLikeChoiceContext = false;
      for (const prop of node.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const propName =
          ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name) ? prop.name.text : '';
        if (propName === 'param') paramExpr = prop.initializer;
        if (propName === 'defaultValue' || propName === 'route') looksLikeChoiceContext = true;
      }
      if (paramExpr && looksLikeChoiceContext) {
        reportParam(resolveStringExpression(paramExpr, constants), 'ViewChoiceContext', node);
      }
    }
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      inspectHashLiteral(node, sf, reportParam);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
}

async function loadBuiltViewLinks(repoRoot) {
  const distFile = path.join(repoRoot, 'packages/protocol/dist/surfaces/view-links.js');
  if (!existsSync(distFile)) return null;
  return import(pathToFileURL(distFile).href);
}

export async function checkViewLinkContract(repoRoot) {
  const errors = [];
  const schema = loadProtocolSchemaFromSource(repoRoot);
  const built = await loadBuiltViewLinks(repoRoot);

  if (schema.routes.size === 0)
    errors.push('Protocol view-links schema defines no canonical routes.');
  if (schema.queryParams.size === 0)
    errors.push('Protocol view-links schema defines no VIEW_QUERY_PARAMETERS.');
  if (schema.privateParams.size === 0)
    errors.push('Protocol view-links schema defines no PRIVATE_VIEW_QUERY_PARAMETERS.');
  for (const key of STRICTLY_UNSHAREABLE_PARAMS) {
    if (schema.queryParams.has(key) || built?.VIEW_QUERY_PARAMETERS?.has(key)) {
      errors.push(`Private/unshareable parameter "${key}" must not be in VIEW_QUERY_PARAMETERS.`);
    }
  }

  const shellRoutes = extractValidShellRoutes(repoRoot);
  const checkedRoutes = [];
  if (!shellRoutes || shellRoutes.size === 0) {
    errors.push('Could not extract VALID_SHELL_ROUTES from app-shell-routing.ts.');
  } else {
    for (const route of [...shellRoutes].sort()) {
      if (NON_SHAREABLE_SHELL_ROUTES.has(route)) continue;
      checkedRoutes.push(route);
      if (!schema.routes.has(route)) {
        errors.push(
          `Shell route "#${route}" in VALID_SHELL_ROUTES is missing from CANONICAL_VIEW_ROUTES.`,
        );
      } else if (built?.validViewRoute && !built.validViewRoute(`#${route}`)) {
        errors.push(`Shell route "#${route}" fails runtime validViewRoute("#${route}").`);
      }
    }
  }

  const discoveredParams = new Set();
  const checkedFiles = [];
  for (const rootRel of APP_SOURCE_ROOTS) {
    for (const file of walkTypeScriptFiles(path.join(repoRoot, rootRel))) {
      checkedFiles.push(path.relative(repoRoot, file).split(path.sep).join('/'));
      scanAppFile(
        file,
        repoRoot,
        ({ file: rel, line, key, source }) => {
          discoveredParams.add(key);
          const allowedInSource = schema.queryParams.has(key) || schema.privateParams.has(key);
          const allowedInBuilt = built
            ? built.VIEW_QUERY_PARAMETERS.has(key) || built.PRIVATE_VIEW_QUERY_PARAMETERS.has(key)
            : true;
          if (!allowedInSource || !allowedInBuilt) {
            errors.push(
              `Unregistered URL parameter "${key}" (${source}) at ${rel}:${line} — register in packages/protocol/src/surfaces/view-links-schema.ts (or view-state.ts).`,
            );
          }
        },
        ({ file: rel, line, expression }) => {
          errors.push(
            `Unauthorized raw navigation mutation "${expression}" at ${rel}:${line} — use url-state.ts / view-state.ts helpers instead.`,
          );
        },
      );
    }
  }

  if (checkedFiles.length === 0) {
    errors.push('Scanned zero source files across Command Center UI and Companion.');
  }

  return {
    errors,
    checkedRoutes,
    checkedFiles,
    discoveredParams: [...discoveredParams].sort(),
    verifiedBuiltProtocol: Boolean(built),
  };
}

async function runCli(argv = process.argv.slice(2)) {
  const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const rootIndex = argv.indexOf('--root');
  const repoRoot = path.resolve(
    rootIndex >= 0 && argv[rootIndex + 1] ? argv[rootIndex + 1] : defaultRoot,
  );
  const result = await checkViewLinkContract(repoRoot);
  if (result.errors.length > 0) {
    console.error(`[view-links] Contract check failed with ${result.errors.length} error(s):`);
    for (const error of result.errors) console.error(`  - ${error}`);
    return 1;
  }
  console.log(
    `[view-links] Contract check passed (${result.checkedRoutes.length} routes, ${result.discoveredParams.length} distinct params across ${result.checkedFiles.length} files${result.verifiedBuiltProtocol ? ', runtime protocol verified' : ''}).`,
  );
  return 0;
}

if (isMainModule(import.meta.url)) {
  process.exit(await runCli());
}
