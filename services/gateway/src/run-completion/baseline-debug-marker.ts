import { createHash } from 'node:crypto';
import path from 'node:path';

import type ts from 'typescript';

import { type ArtifactRef, isRecord, type Run } from '@farmslot/protocol';

import { BASELINE_MARKER_DIR } from '../core/artifact-copy-policy.js';
import { writeAtomicJSON } from '../core/atomic-json.js';
import { loadSlotVars } from '../core/config.js';
import { execArgvOnSlot } from '../core/exec.js';

import type { PublicationManifestReadIO } from './publication-manifest-file.js';

interface MarkerBaselineReceipt {
  version: 1;
  runId: string;
  ticket: string;
  baseSha: string;
  markerSha: string;
}

interface PureAdditionHunk {
  oldStart: number;
  newStart: number;
  newCount: number;
  lines: string[];
}

interface FileMarkerEdit {
  hunks: PureAdditionHunk[];
  usesConsole: boolean;
}

export type BaseFilesSourceReader = (
  filePaths: readonly string[],
) => Promise<ReadonlyMap<string, string | null>>;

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
 * Decode a Git diff `--- ` or `+++ ` path header, stripping any trailing `\t...` suffix
 * (Git appends `\t` on unquoted paths containing spaces) and unquoting Git C-escaped paths.
 */
export function parseGitDiffHeaderPath(
  line: string,
  headerPrefix: '+++ ' | '--- ',
  stripPrefix: 'a/' | 'b/',
): string | undefined {
  if (!line.startsWith(headerPrefix)) return undefined;
  const rest = line.slice(headerPrefix.length);
  let decoded: string;
  if (rest.startsWith('"')) {
    const bytes: number[] = [];
    let closed = false;
    let i = 1;
    while (i < rest.length) {
      const ch = rest[i];
      if (ch === '"') {
        const trailing = rest.slice(i + 1);
        if (trailing !== '' && !trailing.startsWith('\t')) return undefined;
        closed = true;
        break;
      }
      if (ch === '\\') {
        i += 1;
        if (i >= rest.length) return undefined;
        const esc = rest[i];
        if (esc >= '0' && esc <= '7') {
          const octal = rest.slice(i, i + 3);
          if (!/^[0-7]{3}$/.test(octal)) return undefined;
          bytes.push(Number.parseInt(octal, 8));
          i += 3;
          continue;
        }
        const singleEscapes: Record<string, number> = {
          a: 0x07,
          b: 0x08,
          f: 0x0c,
          n: 0x0a,
          r: 0x0d,
          t: 0x09,
          v: 0x0b,
          '"': 0x22,
          '\\': 0x5c,
        };
        const code = singleEscapes[esc];
        if (code === undefined) return undefined;
        bytes.push(code);
        i += 1;
        continue;
      }
      const encoded = Buffer.from(ch, 'utf8');
      for (const byte of encoded) bytes.push(byte);
      i += 1;
    }
    if (!closed) return undefined;
    decoded = Buffer.from(bytes).toString('utf8');
  } else {
    const tabIndex = rest.indexOf('\t');
    decoded = tabIndex === -1 ? rest : rest.slice(0, tabIndex);
  }
  if (!decoded.startsWith(stripPrefix)) return undefined;
  const rel = decoded.slice(stripPrefix.length);
  if (
    !rel ||
    rel.startsWith('/') ||
    rel.includes('\0') ||
    rel.includes('\n') ||
    rel.includes('\r') ||
    rel.split('/').some((segment) => segment === '..')
  )
    return undefined;
  return rel;
}

/** Parse `git cat-file --batch` stdout using exact UTF-8 byte lengths. */
export function parseGitCatFileBatchOutput(
  stdout: string,
  expectedCount: number,
): Array<string | null> {
  const buf = Buffer.from(stdout, 'utf8');
  const results: Array<string | null> = [];
  let offset = 0;
  for (let i = 0; i < expectedCount; i++) {
    if (offset >= buf.length) return Array.from({ length: expectedCount }, () => null);
    const newline = buf.indexOf(0x0a, offset);
    if (newline === -1) return Array.from({ length: expectedCount }, () => null);
    const header = buf.subarray(offset, newline).toString('utf8');
    offset = newline + 1;
    const match = /^[a-f0-9]{40} blob (\d+)$/u.exec(header);
    if (!match) {
      results.push(null);
      continue;
    }
    const size = Number.parseInt(match[1], 10);
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > buf.length) {
      return Array.from({ length: expectedCount }, () => null);
    }
    results.push(buf.subarray(offset, offset + size).toString('utf8'));
    offset += size;
    if (buf[offset] === 0x0a) offset += 1;
  }
  return results;
}

function parsePureAdditionHunkHeader(
  line: string,
): { oldStart: number; newStart: number; newCount: number } | null {
  const match = /^@@ -(\d+),0 \+(\d+)(?:,(\d+))? @@/u.exec(line);
  if (!match) return null;
  const oldStart = Number.parseInt(match[1], 10);
  const newStart = Number.parseInt(match[2], 10);
  const newCount = match[3] ? Number.parseInt(match[3], 10) : 1;
  if (
    !Number.isSafeInteger(oldStart) ||
    !Number.isSafeInteger(newStart) ||
    !Number.isSafeInteger(newCount) ||
    newStart < 1 ||
    newCount < 1
  )
    return null;
  return { oldStart, newStart, newCount };
}

function applyPureAdditionHunks(
  baseSource: string,
  hunks: readonly PureAdditionHunk[],
): { baseSource: string; markerSource: string; addedLineNumbers: ReadonlySet<number> } | null {
  const normalized = baseSource.replace(/\r\n/g, '\n');
  const hasTrailingNewline = normalized.endsWith('\n');
  const baseLines =
    normalized.length === 0
      ? []
      : (hasTrailingNewline ? normalized.slice(0, -1) : normalized).split('\n');
  const outLines: string[] = [];
  const addedLineNumbers = new Set<number>();
  let baseCursor = 0;
  for (const hunk of hunks) {
    if (hunk.lines.length !== hunk.newCount) return null;
    if (hunk.oldStart < baseCursor || hunk.oldStart > baseLines.length) return null;
    while (baseCursor < hunk.oldStart) {
      outLines.push(baseLines[baseCursor++]!);
    }
    if (outLines.length + 1 !== hunk.newStart) return null;
    for (const line of hunk.lines) {
      addedLineNumbers.add(outLines.length);
      outLines.push(line.replace(/\r$/, ''));
    }
  }
  while (baseCursor < baseLines.length) {
    outLines.push(baseLines[baseCursor++]!);
  }
  const markerSource = outLines.join('\n') + (hasTrailingNewline ? '\n' : '');
  return { baseSource: normalized, markerSource, addedLineNumbers };
}

function isStatementEntirelyInLines(
  node: ts.Node,
  source: ts.SourceFile,
  addedLines: ReadonlySet<number>,
): boolean {
  const start = node.getStart(source);
  const end = node.getEnd();
  if (end <= start) return false;
  const startLine = source.getLineAndCharacterOfPosition(start).line;
  const endLine = source.getLineAndCharacterOfPosition(Math.max(start, end - 1)).line;
  for (let line = startLine; line <= endLine; line++) {
    if (!addedLines.has(line)) return false;
  }
  return true;
}

function canonicalAstJson(
  tsMod: typeof ts,
  source: ts.SourceFile,
  skipAddedLines: ReadonlySet<number> | null,
): string {
  const serialize = (node: ts.Node): unknown => {
    const isStatementListHost =
      tsMod.isSourceFile(node) ||
      tsMod.isBlock(node) ||
      tsMod.isModuleBlock(node) ||
      tsMod.isCaseClause(node) ||
      tsMod.isDefaultClause(node);
    const children: unknown[] = [];
    tsMod.forEachChild(node, (child) => {
      if (child.kind === tsMod.SyntaxKind.EndOfFileToken) return;
      if (
        skipAddedLines &&
        isStatementListHost &&
        tsMod.isStatement(child) &&
        isStatementEntirelyInLines(child, source, skipAddedLines)
      ) {
        return;
      }
      children.push(serialize(child));
    });
    if (
      tsMod.isIdentifier(node) ||
      tsMod.isPrivateIdentifier(node) ||
      tsMod.isStringLiteralLike(node) ||
      tsMod.isNumericLiteral(node) ||
      tsMod.isBigIntLiteral(node) ||
      tsMod.isRegularExpressionLiteral(node) ||
      tsMod.isTemplateHead(node) ||
      tsMod.isTemplateMiddle(node) ||
      tsMod.isTemplateTail(node) ||
      tsMod.isJsxText(node)
    ) {
      return [node.kind, node.text, children];
    }
    return [node.kind, children];
  };
  return JSON.stringify(serialize(source));
}

/**
 * Proves that inserting the marker hunks into `baseSource` did not hijack any unbraced
 * control-flow body (`if`/`else`/`for`/`while`/`do`/labeled) or alter surrounding AST structure
 * via ASI/parsing hazards: removing ONLY statements strictly inside the added lines from
 * multi-statement containers (`SourceFile`, `Block`, `ModuleBlock`, `CaseClause`, `DefaultClause`)
 * must yield an AST identical to `baseSource`.
 */
export async function markerPreservesBaseAst(
  baseSource: string,
  hunks: readonly PureAdditionHunk[],
  filePath: string,
): Promise<boolean> {
  const applied = applyPureAdditionHunks(baseSource, hunks);
  if (!applied) return false;
  const tsMod = await import('typescript');
  const baseAst = tsMod.createSourceFile(
    filePath,
    applied.baseSource,
    tsMod.ScriptTarget.Latest,
    true,
  );
  const markerAst = tsMod.createSourceFile(
    filePath,
    applied.markerSource,
    tsMod.ScriptTarget.Latest,
    true,
  );
  if (hasParseError(tsMod, baseAst) || hasParseError(tsMod, markerAst)) return false;
  return (
    canonicalAstJson(tsMod, baseAst, null) ===
    canonicalAstJson(tsMod, markerAst, applied.addedLineNumbers)
  );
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

/** Pure read-only formatting/inspection helpers allowed inside marker guards and log arguments. */
function isAllowedPureDiagnosticCall(tsMod: typeof ts, call: ts.CallExpression): boolean {
  const callee = call.expression;
  if (tsMod.isIdentifier(callee)) {
    return callee.text === 'String' || callee.text === 'Number' || callee.text === 'Boolean';
  }
  if (tsMod.isPropertyAccessExpression(callee) && tsMod.isIdentifier(callee.expression)) {
    const obj = callee.expression.text;
    const method = callee.name.text;
    if (obj === 'JSON' && method === 'stringify') return true;
    if (obj === 'Array' && method === 'isArray') return true;
    if (obj === 'Object' && (method === 'keys' || method === 'values' || method === 'entries'))
      return true;
    if (obj === 'Number' && (method === 'isFinite' || method === 'isNaN' || method === 'isInteger'))
      return true;
  }
  return false;
}

/** Only added diagnostic statements qualify, never a subject that labels a product edit as debug. */
export async function isTicketMarkerCommit(
  output: string,
  baseSha: string,
  markerSha: string,
  ticket: string,
  readBaseFiles?: BaseFilesSourceReader,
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
  let currentHunkHeader: { oldStart: number; newStart: number; newCount: number } | null = null;
  let currentFileHunks: PureAdditionHunk[] = [];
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
  /** Every modified file's hunks and console usage, verified against base file source when available. */
  const fileEdits = new Map<string, FileMarkerEdit>();
  const finishHunk = () => {
    if (!added.length) {
      currentHunkHeader = null;
      return true;
    }
    if (!currentHunkHeader) return false;
    const hunkLines = [...added];
    currentFileHunks.push({ ...currentHunkHeader, lines: hunkLines });
    currentHunkHeader = null;
    const source = tsMod.createSourceFile(
      'marker.ts',
      hunkLines.join('\n'),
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
    if (tsMod.isCallExpression(node)) {
      if (!isAllowedPureDiagnosticCall(tsMod, node)) return true;
      return node.arguments.some(writesValue);
    }
    if (
      tsMod.isDeleteExpression(node) ||
      tsMod.isAwaitExpression(node) ||
      tsMod.isYieldExpression(node) ||
      tsMod.isNewExpression(node) ||
      tsMod.isTaggedTemplateExpression(node) ||
      tsMod.isArrowFunction(node) ||
      tsMod.isFunctionExpression(node) ||
      tsMod.isClassExpression(node)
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
    if (justified && currentFileHunks.length > 0) {
      if (!currentFile) return false;
      fileEdits.set(currentFile, {
        hunks: currentFileHunks,
        usesConsole: loggedThrough.has('console'),
      });
    }
    importedBindings.clear();
    loggedThrough.clear();
    loggedGlobalConsoleMethod = false;
    currentFile = undefined;
    currentFileHunks = [];
    return justified;
  };

  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      if (!finishHunk() || !closeFile()) return false;
      files += 1;
    } else if (line.startsWith('@@ ')) {
      if (!finishHunk()) return false;
      const header = parsePureAdditionHunkHeader(line);
      if (!header) return false;
      currentHunkHeader = header;
    } else if (line.startsWith('+++ ')) {
      const parsed = parseGitDiffHeaderPath(line, '+++ ', 'b/');
      if (!parsed) return false;
      currentFile = parsed;
    } else if (line.startsWith('--- ')) {
      if (!parseGitDiffHeaderPath(line, '--- ', 'a/')) return false;
      continue;
    } else if (line.startsWith('+')) added.push(line.slice(1));
    else if (line.startsWith('index ')) {
      if (!/^index [a-f0-9]+\.\.[a-f0-9]+ 100(?:644|755)$/u.test(line)) return false;
    } else if (line !== '') return false; // Deletions, renames, modes, binary data and context all refuse.
  }
  if (!(finishHunk() && closeFile() && files > 0 && markers > 0)) return false;

  if (fileEdits.size > 0 && readBaseFiles) {
    const targets = [...fileEdits.keys()];
    const sources = await readBaseFiles(targets);
    for (const [filePath, edit] of fileEdits) {
      const baseSource = sources.get(filePath) ?? null;
      if (baseSource === null) return false;
      if (edit.usesConsole && (await fileDeclaresConsoleBinding(baseSource, filePath)))
        return false;
      if (!(await markerPreservesBaseAst(baseSource, edit.hunks, filePath))) return false;
    }
  }
  return true;
}

/** Capture verifies Git once per marker commit; retained readers admit only the exact gateway-owned, pinned receipt. */
export function markerBaselineVerifier(run: Run, inventory: readonly ArtifactRef[] | null) {
  const checks = new Map<string, Promise<boolean>>();
  const commitShows = new Map<string, Promise<string | null>>();
  const baseFiles = new Map<string, string | null>();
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
    const readBaseFiles: BaseFilesSourceReader = async (filePaths) => {
      const results = new Map<string, string | null>();
      const uncached: string[] = [];
      for (const filePath of filePaths) {
        const cacheKey = `${matchedBase}:${filePath}`;
        if (baseFiles.has(cacheKey)) {
          results.set(filePath, baseFiles.get(cacheKey) ?? null);
        } else {
          uncached.push(filePath);
        }
      }
      if (uncached.length > 0) {
        // Read all needed base blobs in one bounded slot call using positional argv (no shell interpolation).
        const batchResult = await execArgvOnSlot(
          vars,
          [
            'sh',
            '-c',
            'base=$1; shift; for p in "$@"; do printf "%s:%s\\n" "$base" "$p"; done | git --no-replace-objects cat-file --batch',
            '_',
            matchedBase,
            ...uncached,
          ],
          { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 },
        );
        const parsed =
          batchResult.exitCode === 0
            ? parseGitCatFileBatchOutput(batchResult.stdout, uncached.length)
            : uncached.map(() => null);
        uncached.forEach((filePath, index) => {
          const content = parsed[index] ?? null;
          baseFiles.set(`${matchedBase}:${filePath}`, content);
          results.set(filePath, content);
        });
      }
      return results;
    };
    if (
      !(await isTicketMarkerCommit(
        showStdout,
        matchedBase,
        markerSha,
        run.ticketOrPr,
        readBaseFiles,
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
