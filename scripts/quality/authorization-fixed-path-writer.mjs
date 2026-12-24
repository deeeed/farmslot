// Reviews the one disk write the authorization guard lets a member method reach.
import { resolve } from 'node:path';

import ts from 'typescript';

/**
 * The one disk write a member method may reach (ADR-084): held review requests have to survive a
 * restart. `fixedPathWriterProblems` checks that the caller's data cannot choose where it writes.
 */
export const fixedPathWriter = {
  file: 'services/gateway/src/pr-rules/held-request-file.ts',
  name: 'writeHeldRequests',
  calls: ['renameSync', 'writeFileSync'],
};

export function fixedPathWriterProblems(program, repoRoot) {
  const file = program.getSourceFile(resolve(repoRoot, fixedPathWriter.file));
  const declaration = file?.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === fixedPathWriter.name,
  );
  if (!declaration) return [`${fixedPathWriter.name} is missing from ${fixedPathWriter.file}`];
  return fixedPathWriterFindings(declaration, file);
}

/**
 * The writer calls exactly its named file primitives, and no parameter reaches a path. Everything
 * else it calls has to be a pure path or JSON helper, so a new call is reviewed here first.
 */
function fixedPathWriterFindings(declaration, file) {
  const findings = [];
  const tainted = new Set(declaration.parameters.map((entry) => entry.name.getText(file)));
  const mentions = (node) =>
    (ts.isIdentifier(node) && tainted.has(node.text)) ||
    (ts.forEachChild(node, (child) => mentions(child) || undefined) ?? false);
  const writes = [];
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer && mentions(node.initializer))
      for (const name of node.name.getText(file).match(/[\w$]+/gu) ?? []) tainted.add(name);
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      mentions(node.right)
    )
      findings.push(`${fixedPathWriter.name} may not reassign from its caller's data`);
    if (ts.isCallExpression(node)) {
      const name = calledName(node.expression);
      if (fixedPathWriter.calls.includes(name)) {
        writes.push(name);
        const paths = name === 'renameSync' ? node.arguments : node.arguments.slice(0, 1);
        if (paths.some(mentions))
          findings.push(`${fixedPathWriter.name} lets its caller choose a path in ${name}`);
      } else if (!['resolve', 'farmslotRoot', 'stringify'].includes(name)) {
        findings.push(`${fixedPathWriter.name} calls '${name}', which is not reviewed for it`);
      } else if (name === 'resolve' && node.arguments.some(mentions)) {
        findings.push(`${fixedPathWriter.name} builds a path from its caller's data`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(declaration.body);
  if ([...writes].sort().join() !== [...fixedPathWriter.calls].sort().join())
    findings.push(
      `${fixedPathWriter.name} must call each of ${fixedPathWriter.calls.join(', ')} once`,
    );
  return findings;
}

/** Proves the writer check refuses a path taken from the caller, directly or through a variable. */
export function fixedPathWriterFixtureProblems() {
  const refused = (body) => {
    const file = ts.createSourceFile(
      'fixture.ts',
      `function writeHeldRequests(requests) { ${body} }`,
      ts.ScriptTarget.Latest,
      true,
    );
    return fixedPathWriterFindings(file.statements[0], file).length > 0;
  };
  const cases = [
    'writeFileSync(requests.path, JSON.stringify(requests)); renameSync("a", "b");',
    'const to = requests[0].id; writeFileSync("a", JSON.stringify(requests)); renameSync("a", to);',
    'const { id } = requests[0]; writeFileSync("a", ""); renameSync("a", id);',
    'writeFileSync("a", JSON.stringify(requests)); renameSync("a", "b"); execSync("true");',
  ];
  return cases.every(refused) ? [] : ['fixed-path writer negative fixture was not rejected'];
}

/** The name a call uses, or '' when it has none. */
export function calledName(expression) {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (
    ts.isElementAccessExpression(expression) &&
    ts.isStringLiteral(expression.argumentExpression)
  ) {
    return expression.argumentExpression.text;
  }
  return '';
}
