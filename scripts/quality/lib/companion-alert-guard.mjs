import { createRequire } from 'node:module';

const ts = createRequire(import.meta.url)('typescript');

const RN = 'react-native';
const WORTH_PARSING = /\bAlert\b/;
/** Every source the alert guard reads; the size checks walk TypeScript only. */
export const ALERT_GUARD_SOURCE = /\.(tsx?|jsx?|mjs|cjs)$/;

function scriptKind(rel) {
  if (rel.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (rel.endsWith('.ts')) return ts.ScriptKind.TS;
  return rel.endsWith('.jsx') ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
}

/** `Alert` as a member name: `RN.Alert` or `RN['Alert']`. */
function alertMember(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text === 'Alert';
  return (
    ts.isElementAccessExpression(node) &&
    ts.isStringLiteralLike(node.argumentExpression) &&
    node.argumentExpression.text === 'Alert'
  );
}

const isReactNative = (node) => ts.isStringLiteralLike(node) && node.text === RN;
/** `require('react-native')` or `import('react-native')`, awaited or parenthesized. */
function isLoadReactNative(node) {
  while (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node)) node = node.expression;
  const loader =
    ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'));
  return loader && node.arguments.length === 1 && isReactNative(node.arguments[0]);
}

function scanSource(rel, source) {
  const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, scriptKind(rel));
  const namespaces = new Set();
  const lines = [];
  const at = (node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  // `RN` from `import * as RN` or `import RN`, or `require` / `import()` of react-native itself.
  const isModule = (node) =>
    (ts.isIdentifier(node) && namespaces.has(node.text)) || isLoadReactNative(node);

  const visit = (node) => {
    if (ts.isImportDeclaration(node) && isReactNative(node.moduleSpecifier)) {
      const clause = node.importClause;
      if (!clause || clause.isTypeOnly) return;
      if (clause.name) namespaces.add(clause.name.text);
      const bindings = clause.namedBindings;
      if (!bindings) return;
      if (ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
      else {
        for (const element of bindings.elements) {
          // The imported name, so `import { Alert as Dialog }` is still the native Alert.
          if (!element.isTypeOnly && (element.propertyName ?? element.name).text === 'Alert') {
            lines.push(at(element));
          }
        }
      }
      return;
    }
    if (alertMember(node) && isModule(node.expression)) {
      lines.push(at(node));
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isLoadReactNative(node.initializer)
    ) {
      // `const RN = require('react-native')` or `await import(...)`: later `RN.Alert` reaches it.
      namespaces.add(node.name.text);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      isModule(node.initializer)
    ) {
      for (const element of node.name.elements) {
        const name = element.propertyName ?? element.name;
        if (ts.isIdentifier(name) && name.text === 'Alert') lines.push(at(element));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return lines;
}

/** Each place one companion source file reaches React Native's `Alert`. */
export function findNativeAlerts(rel, source) {
  if (!WORTH_PARSING.test(source) || !source.includes(RN)) return [];
  return scanSource(rel, source).map((line) => ({
    file: rel,
    line,
    message: 'React Native Alert; use toast or showConfirm / confirmAction from lib/feedback',
  }));
}
