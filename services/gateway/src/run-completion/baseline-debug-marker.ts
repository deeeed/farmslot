import { createHash } from 'node:crypto';
import path from 'node:path';

import type ts from 'typescript';

import { type ArtifactRef, isRecord, type Run } from '@farmslot/protocol';

import { BASELINE_MARKER_DIR } from '../core/artifact-copy-policy.js';
import { writeAtomicJSON } from '../core/atomic-json.js';
import { loadSlotVars } from '../core/config.js';
import { execArgvOnSlot } from '../core/exec.js';

import type { PublicationManifestReadIO } from './publication-artifacts.js';

interface MarkerBaselineReceipt {
  version: 1;
  runId: string;
  ticket: string;
  baseSha: string;
  markerSha: string;
}

export type BaseFileSourceReader = (filePath: string) => Promise<string | null>;

function hasParseError(tsMod: typeof ts, node: ts.Node): boolean {
  return (
    Boolean(node.flags & tsMod.NodeFlags.ThisNodeHasError) ||
    Boolean(tsMod.forEachChild(node, (child) => hasParseError(tsMod, child)))
  );
}

function bindingNameDeclares(tsMod: typeof ts, name: ts.BindingName, identifier: string): boolean {
  if (tsMod.isIdentifier(name)) return name.text === identifier;
  for (const element of name.elements) {
    if (!tsMod.isOmittedExpression(element) && bindingNameDeclares(tsMod, element.name, identifier))
      return true;
  }
  return false;
}

/**
 * Returns true if the surrounding file declares or imports any runtime binding named `console`
 * (or uses `with (...)`, or fails to parse cleanly), which could shadow global `console`.
 */
export async function fileDeclaresConsoleBinding(
  sourceText: string,
  filePath: string,
): Promise<boolean> {
  const tsMod = await import('typescript');
  const source = tsMod.createSourceFile(filePath, sourceText, tsMod.ScriptTarget.Latest, true);
  if (hasParseError(tsMod, source)) return true;

  const visit = (node: ts.Node): boolean => {
    if (tsMod.isWithStatement(node)) return true;
    if (tsMod.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (clause && clause.phaseModifier !== tsMod.SyntaxKind.TypeKeyword) {
        if (clause.name?.text === 'console') return true;
        if (clause.namedBindings) {
          if (tsMod.isNamespaceImport(clause.namedBindings)) {
            if (clause.namedBindings.name.text === 'console') return true;
          } else {
            for (const element of clause.namedBindings.elements) {
              if (!element.isTypeOnly && element.name.text === 'console') return true;
            }
          }
        }
      }
    } else if (tsMod.isImportEqualsDeclaration(node)) {
      if (!node.isTypeOnly && node.name.text === 'console') return true;
    } else if (tsMod.isVariableDeclaration(node) || tsMod.isParameter(node)) {
      if (bindingNameDeclares(tsMod, node.name, 'console')) return true;
    } else if (
      tsMod.isFunctionDeclaration(node) ||
      tsMod.isFunctionExpression(node) ||
      tsMod.isClassDeclaration(node) ||
      tsMod.isClassExpression(node) ||
      tsMod.isEnumDeclaration(node) ||
      tsMod.isModuleDeclaration(node)
    ) {
      if (node.name && tsMod.isIdentifier(node.name) && node.name.text === 'console') return true;
    } else if (tsMod.isCatchClause(node) && node.variableDeclaration) {
      if (bindingNameDeclares(tsMod, node.variableDeclaration.name, 'console')) return true;
    }
    return Boolean(tsMod.forEachChild(node, visit));
  };

  return visit(source);
}

/** Only added diagnostic statements qualify, never a subject that labels a product edit as debug. */
export async function isTicketMarkerCommit(
  output: string,
  baseSha: string,
  markerSha: string,
  ticket: string,
  readBaseFile?: BaseFileSourceReader,
): Promise<boolean> {
  const tsMod = await import('typescript');
  const [sha, parents, subject, patch] = output.split('\0');
  if (
    sha !== markerSha ||
    parents !== baseSha ||
    subject !== `debug(${ticket}): add reproduction marker` ||
    !patch
  )
    return false;
  let added: string[] = [];
  let files = 0;
  let markers = 0;
  let currentFile: string | undefined;
  /** Logger objects the worker templates prescribe for a marker, and nothing else. */
  const loggerObjects = new Set(['DevLogger', 'Logger', 'console']);
  /** Diagnostic methods admitted on the global `console` only, never an import bound as `console`. */
  const globalConsoleMethods = new Set(['error', 'warn', 'info', 'debug']);
  /** Names an added import bound, checked at the end against the loggers actually logged through. */
  const importedBindings = new Set<string>();
  const loggedThrough = new Set<string>();
  /** Non-`log` console diagnostic calls are admitted for the global console only, never an import bound as `console`. */
  let loggedGlobalConsoleMethod = false;
  /** Files whose added marker statements invoke `console.*`, checked against base file source for shadowing. */
  const filesUsingConsole = new Set<string>();
  const finishHunk = () => {
    if (!added.length) return true;
    const source = tsMod.createSourceFile(
      'marker.ts',
      added.join('\n'),
      tsMod.ScriptTarget.Latest,
      true,
    );
    added = [];
    if (hasParseError(tsMod, source) || !source.statements.length) return false;
    const onlyLogs = (statement: ts.Statement): boolean => {
      // A file that does not already import its logger needs the import to log
      // at all, which is why a template-conformant marker commit adds one. Only
      // a plain value import binding a name, and only when that name is what
      // the marker logs through — checked once the whole patch is read.
      if (tsMod.isImportDeclaration(statement)) {
        const clause = statement.importClause;
        // No import clause at all is a side-effect-only import, which runs
        // module code; a phase modifier is `type` (binds nothing) or `defer`.
        if (!clause || clause.phaseModifier !== undefined) return false;
        // The module has to BE a logger module. Without this, the binding name
        // was the only rule, so `import { track as Logger } from './analytics'`
        // read as a logger import, loaded that module and aliased something
        // else behind a logger name — and a namespace import called `console`
        // shadowed the global for the rest of the file.
        if (
          !tsMod.isStringLiteralLike(statement.moduleSpecifier) ||
          !/(?:^|\/)(?:dev-?)?logger$/iu.test(
            statement.moduleSpecifier.text.replace(/\.[jt]sx?$/u, ''),
          )
        )
          return false;
        if (clause.namedBindings && tsMod.isNamespaceImport(clause.namedBindings)) return false;
        const bound: string[] = [];
        // A default import binds the module's own export under the name the
        // marker logs through; a named one must not rename, so the name in the
        // log is the name the logger module exports.
        if (clause.name) bound.push(clause.name.text);
        if (clause.namedBindings)
          for (const element of clause.namedBindings.elements) {
            if (element.isTypeOnly || element.propertyName) return false;
            bound.push(element.name.text);
          }
        if (!bound.length) return false;
        for (const name of bound) importedBindings.add(name);
        return true;
      }
      if (tsMod.isIfStatement(statement)) {
        if (statement.elseStatement || writesValue(statement.expression)) return false;
        return tsMod.isBlock(statement.thenStatement)
          ? statement.thenStatement.statements.length > 0 &&
              statement.thenStatement.statements.every(onlyLogs)
          : onlyLogs(statement.thenStatement);
      }
      if (!tsMod.isExpressionStatement(statement) || !tsMod.isCallExpression(statement.expression))
        return false;
      const call = statement.expression;
      // Mobile logs through DevLogger or Logger, Terminal and Extension through
      // console; the gate used to admit only the first, so no template could
      // ever produce a marker it accepted.
      const loggerObject =
        tsMod.isPropertyAccessExpression(call.expression) &&
        tsMod.isIdentifier(call.expression.expression) &&
        (call.expression.name.text === 'log' ||
          (call.expression.expression.text === 'console' &&
            globalConsoleMethods.has(call.expression.name.text)))
          ? call.expression.expression.text
          : undefined;
      if (!loggerObject || !loggerObjects.has(loggerObject)) return false;
      const message = call.arguments[0];
      const prefix =
        message &&
        (tsMod.isStringLiteralLike(message)
          ? message.text
          : tsMod.isTemplateExpression(message)
            ? message.head.text
            : undefined);
      if (!prefix?.startsWith(`[${ticket}] BUG_MARKER:`) || call.arguments.some(writesValue))
        return false;
      loggedThrough.add(loggerObject);
      if (
        tsMod.isPropertyAccessExpression(call.expression) &&
        globalConsoleMethods.has(call.expression.name.text)
      )
        loggedGlobalConsoleMethod = true;
      markers += 1;
      return true;
    };
    return source.statements.every(onlyLogs);
  };

  function writesValue(node: ts.Node): boolean {
    if (
      tsMod.isBinaryExpression(node) &&
      node.operatorToken.kind >= tsMod.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= tsMod.SyntaxKind.LastAssignment
    )
      return true;
    if (
      (tsMod.isPrefixUnaryExpression(node) || tsMod.isPostfixUnaryExpression(node)) &&
      (node.operator === tsMod.SyntaxKind.PlusPlusToken ||
        node.operator === tsMod.SyntaxKind.MinusMinusToken)
    )
      return true;
    if (
      tsMod.isDeleteExpression(node) ||
      tsMod.isAwaitExpression(node) ||
      tsMod.isNewExpression(node) ||
      tsMod.isArrowFunction(node) ||
      tsMod.isFunctionExpression(node)
    )
      return true;
    return Boolean(tsMod.forEachChild(node, writesValue));
  }

  /**
   * An import earns its place only by being the logger the marker logs through
   * IN THE SAME FILE. Commit-wide sets let an import in one file be justified
   * by a marker in another, so the sets close and reset at each file boundary.
   */
  const closeFile = (): boolean => {
    const justified =
      [...importedBindings].every((name) => loggedThrough.has(name)) &&
      !(loggedGlobalConsoleMethod && importedBindings.has('console'));
    if (justified && loggedThrough.has('console')) {
      if (!currentFile) return false;
      filesUsingConsole.add(currentFile);
    }
    importedBindings.clear();
    loggedThrough.clear();
    loggedGlobalConsoleMethod = false;
    currentFile = undefined;
    return justified;
  };

  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      if (!finishHunk() || !closeFile()) return false;
      files += 1;
    } else if (line.startsWith('@@ ')) {
      if (!finishHunk()) return false;
    } else if (line.startsWith('+++ b/')) {
      currentFile = line.slice('+++ b/'.length);
    } else if (line.startsWith('--- a/')) {
      continue;
    } else if (line.startsWith('+')) added.push(line.slice(1));
    else if (line.startsWith('index ')) {
      if (!/^index [a-f0-9]+\.\.[a-f0-9]+ 100(?:644|755)$/u.test(line)) return false;
    } else if (line !== '') return false; // Deletions, renames, modes, binary data and context all refuse.
  }
  if (!(finishHunk() && closeFile() && files > 0 && markers > 0)) return false;

  if (filesUsingConsole.size > 0 && readBaseFile) {
    for (const filePath of filesUsingConsole) {
      const baseSource = await readBaseFile(filePath);
      if (baseSource === null || (await fileDeclaresConsoleBinding(baseSource, filePath)))
        return false;
    }
  }
  return true;
}

/** Capture verifies Git once per marker commit; retained readers admit only the exact gateway-owned, pinned receipt. */
export function markerBaselineVerifier(run: Run, inventory: readonly ArtifactRef[] | null) {
  const checks = new Map<string, Promise<boolean>>();
  const commitShows = new Map<string, Promise<string | null>>();
  const baseFiles = new Map<string, Promise<string | null>>();
  return (
    markerSha: string,
    baseShas: string | readonly string[],
    io: PublicationManifestReadIO,
    artifactsDir: string,
  ): Promise<boolean> => {
    const candidates = [
      ...new Set(
        (typeof baseShas === 'string' ? [baseShas] : baseShas).filter((sha) =>
          /^[a-f0-9]{40}$/u.test(sha),
        ),
      ),
    ];
    if (!candidates.length) return Promise.resolve(false);
    const key = `${markerSha}:${candidates.join(',')}`;
    let pending = checks.get(key);
    if (!pending) {
      pending = verify(markerSha, candidates, io, artifactsDir);
      checks.set(key, pending);
    }
    return pending;
  };
  async function verify(
    markerSha: string,
    candidates: readonly string[],
    io: PublicationManifestReadIO,
    artifactsDir: string,
  ): Promise<boolean> {
    if (run.flowType !== 'fix-bug' || !run.taskFile || !/^[a-f0-9]{40}$/u.test(markerSha))
      return false;
    if (inventory !== null) {
      for (const baseSha of candidates) {
        const relative = `${BASELINE_MARKER_DIR}/${baseSha}-${markerSha}.json`;
        const expected: MarkerBaselineReceipt = {
          version: 1,
          runId: run.id,
          ticket: run.ticketOrPr,
          baseSha,
          markerSha,
        };
        const digest = inventory
          .find((entry) => entry.path === `artifacts/${relative}`)
          ?.sha256?.replace(/^sha256:/u, '');
        if (!digest) continue;
        const bytes = await io.readText(path.join(artifactsDir, relative));
        if (!bytes || createHash('sha256').update(bytes).digest('hex') !== digest) continue;
        let receipt: unknown;
        try {
          receipt = JSON.parse(bytes);
        } catch {
          continue;
        } // Malformed retained metadata grants no admission.
        if (
          isRecord(receipt) &&
          Object.entries(expected).every(([key, value]) => receipt[key] === value)
        )
          return true;
      }
      return false;
    }
    if (!run.slotId) return false;
    const vars = await loadSlotVars(run.slotId);
    if (vars.projectName !== run.project) return false;
    let showPromise = commitShows.get(markerSha);
    if (!showPromise) {
      showPromise = execArgvOnSlot(
        vars,
        [
          'git',
          '--no-replace-objects',
          'show',
          '--format=%H%x00%P%x00%s%x00',
          '--no-ext-diff',
          '--no-textconv',
          '--no-renames',
          '--unified=0',
          markerSha,
          '--',
        ],
        { timeout: 10_000, maxBuffer: 1024 * 1024 },
      ).then((result) => (result.exitCode === 0 ? result.stdout : null));
      commitShows.set(markerSha, showPromise);
    }
    const showStdout = await showPromise;
    if (showStdout === null) return false;
    const parents = showStdout.split('\0')[1] ?? '';
    const matchedBase = candidates.find((base) => base === parents);
    if (!matchedBase) return false;
    const readBaseFile: BaseFileSourceReader = (filePath) => {
      const cacheKey = `${matchedBase}:${filePath}`;
      let pending = baseFiles.get(cacheKey);
      if (!pending) {
        pending = execArgvOnSlot(
          vars,
          ['git', '--no-replace-objects', 'show', `${matchedBase}:${filePath}`],
          { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
        ).then((result) => (result.exitCode === 0 ? result.stdout : null));
        baseFiles.set(cacheKey, pending);
      }
      return pending;
    };
    if (
      !(await isTicketMarkerCommit(
        showStdout,
        matchedBase,
        markerSha,
        run.ticketOrPr,
        readBaseFile,
      ))
    )
      return false;
    const relative = `${BASELINE_MARKER_DIR}/${matchedBase}-${markerSha}.json`;
    const expected: MarkerBaselineReceipt = {
      version: 1,
      runId: run.id,
      ticket: run.ticketOrPr,
      baseSha: matchedBase,
      markerSha,
    };
    await writeAtomicJSON(path.join(path.dirname(run.taskFile), 'artifacts', relative), expected);
    return true;
  }
}
