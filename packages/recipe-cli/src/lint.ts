import { Script } from 'node:vm';

import { type Command } from 'commander';

import {
  isRecord,
  normalizeRecipeClaimId,
  RECIPE_CLAIM_KINDS,
  type RecipeClaimDeclaration,
  type RecipeClaimKind,
  type RecipeValidationFinding,
  type RecipeValidationResult,
} from '@farmslot/protocol';
import { type RecipeLibrarySource, resolveRecipeLibrarySources } from '@farmslot/recipe-runner';
import {
  readRecipeCliJsonFile,
  resolveRecipeCliPath,
  validateRecipeCliInput,
} from '@farmslot/recipe-runner/cli/support';
import { recipeClaimDeclarationsConflict } from '@farmslot/recipe-runner/evidence';

import { registeredTaskClaims } from './harness/acceptance-ledger.js';

export interface RecipeLintOptions {
  recipePath: string;
  actionManifestPath?: string;
  /** Task whose registered acceptance criteria the recipe's proofTargets must match. */
  taskDir?: string;
  librarySources?: RecipeLibrarySource[];
}

/**
 * Check a recipe before running it: schema and manifest validity, claim text against the task's
 * registered criteria, and shell quoting in command nodes. Nothing in the recipe is executed.
 */
export async function lintRecipe(options: RecipeLintOptions): Promise<RecipeValidationResult> {
  const validation = await validateRecipeCliInput({
    recipePath: options.recipePath,
    actionManifestPath: options.actionManifestPath,
    // Required parameters arrive with the run; lint checks the document and its graph.
    deferRuntimeParams: true,
    ...(options.librarySources?.length ? { librarySources: options.librarySources } : {}),
  });
  const recipe = await readRecipeCliJsonFile(options.recipePath);
  const findings: RecipeValidationFinding[] = [
    ...validation.findings,
    ...(options.taskDir ? claimFindings(recipe, resolveRecipeCliPath(options.taskDir)) : []),
    ...commandFindings(recipe),
  ];
  const errors = findings.filter((finding) => finding.severity === 'error').length;
  return {
    status: errors ? 'invalid' : 'valid',
    findings,
    summary: { errors, warnings: findings.length - errors },
  };
}

function claimFindings(recipe: unknown, taskDir: string): RecipeValidationFinding[] {
  const registered = new Map(
    (registeredTaskClaims(taskDir) ?? []).map((claim) => [
      normalizeRecipeClaimId(claim.id),
      { ...claim, id: normalizeRecipeClaimId(claim.id) },
    ]),
  );
  const targets = isRecord(recipe) && Array.isArray(recipe.proofTargets) ? recipe.proofTargets : [];
  const findings: RecipeValidationFinding[] = [];
  // The same rules the runner applies when it plans the recipe's evidence (planRecipeEvidence).
  for (const [index, target] of targets.entries()) {
    if (!isRecord(target) || typeof target.id !== 'string' || typeof target.claim !== 'string')
      continue;
    const id = normalizeRecipeClaimId(target.id);
    const expected = registered.get(id);
    const declared: RecipeClaimDeclaration = {
      id,
      claim: target.claim,
      ...(isClaimKind(target.kind) ? { kind: target.kind } : {}),
    };
    const path = `proofTargets[${index}].claim`;
    if (expected === undefined && (declared.kind ?? 'acceptance') === 'acceptance') {
      findings.push({
        severity: 'error',
        code: 'recipe.claim_unregistered',
        path: `proofTargets[${index}].id`,
        message: `Claim ${id} is not registered by the task. Registered: ${[...registered.keys()].join(', ') || 'none'}.`,
      });
    } else if (expected !== undefined && recipeClaimDeclarationsConflict(expected, declared)) {
      findings.push({
        severity: 'error',
        code: 'recipe.claim_mismatch',
        path: expected.claim === declared.claim ? `proofTargets[${index}].kind` : path,
        message:
          expected.claim === declared.claim
            ? `Claim ${id} is a registered acceptance criterion; a ${declared.kind} target cannot reuse its id.`
            : claimDiff(id, expected.claim, declared.claim),
      });
    }
  }
  return findings;
}

const CLAIM_KINDS: ReadonlySet<string> = new Set(RECIPE_CLAIM_KINDS);

function isClaimKind(value: unknown): value is RecipeClaimKind {
  return typeof value === 'string' && CLAIM_KINDS.has(value);
}

function claimDiff(id: string, registered: string, supplied: string): string {
  let at = 0;
  while (at < registered.length && registered[at] === supplied[at]) at++;
  const excerpt = (text: string) =>
    `${at > 20 ? '…' : ''}${text.slice(Math.max(0, at - 20), at + 40)}${at + 40 < text.length ? '…' : ''}`;
  return (
    `Claim ${id} differs from the registered criterion at character ${at + 1} ` +
    `(registered ${JSON.stringify(excerpt(registered))}, supplied ${JSON.stringify(excerpt(supplied))}). ` +
    `Copy the registered text exactly.\n- Registered: ${JSON.stringify(registered)}\n+ Supplied: ${JSON.stringify(supplied)}`
  );
}

function commandFindings(recipe: unknown): RecipeValidationFinding[] {
  const nodes =
    isRecord(recipe) && isRecord(recipe.workflow) && isRecord(recipe.workflow.nodes)
      ? recipe.workflow.nodes
      : {};
  const findings: RecipeValidationFinding[] = [];
  for (const [nodeId, node] of Object.entries(nodes)) {
    if (!isRecord(node) || node.action !== 'command') continue;
    const field = typeof node.cmd === 'string' ? 'cmd' : 'command';
    const command = node[field];
    if (typeof command !== 'string') continue;
    const path = `workflow.nodes.${nodeId}.${field}`;
    for (const problem of shellProblems(command)) {
      findings.push({
        severity: 'error',
        code: problem.code,
        path,
        message: `Node ${nodeId}: ${problem.message}`,
      });
    }
  }
  return findings;
}

type QuotedShell = 'single' | 'double' | 'ansi';
type ShellQuote = 'none' | QuotedShell;

interface ShellSegment {
  quote: ShellQuote;
  /** Source text, quotes excluded. */
  raw: string;
  start: number;
}

interface ShellWord {
  segments: ShellSegment[];
  operator?: boolean;
}

interface ShellProblem {
  code: 'recipe.command_unbalanced_quote' | 'recipe.command_eval_payload';
  message: string;
}

const QUOTE_FIXES: Record<QuotedShell, string> = {
  single: "Close it, or write a literal single quote inside single quotes as '\\''.",
  double: 'Close it, or escape a literal double quote as \\".',
  ansi: "Close it, or escape a literal single quote as \\'.",
};

const QUOTE_NAMES: Record<QuotedShell, string> = {
  single: 'single quote',
  double: 'double quote',
  ansi: "$'…' quote",
};

/** POSIX word splitting, enough to find unterminated quotes and the words given to `node -e`. */
function scanShell(command: string): {
  words: ShellWord[];
  open?: { quote: QuotedShell; at: number };
} {
  const words: ShellWord[] = [];
  const heredocs: { delimiter: string; strip: boolean }[] = [];
  let word: ShellWord | undefined;
  const append = (quote: ShellQuote, raw: string, start: number) => {
    word ??= { segments: [] };
    const last = word.segments.at(-1);
    if (quote === 'none' && last?.quote === 'none') last.raw += raw;
    else word.segments.push({ quote, raw, start });
  };
  const finish = () => {
    if (word) words.push(word);
    word = undefined;
  };
  let i = 0;
  while (i < command.length) {
    const char = command[i]!;
    if (char === '\n') {
      finish();
      words.push({ segments: [{ quote: 'none', raw: char, start: i }], operator: true });
      i++;
      // Heredoc bodies are data; their quotes are not shell syntax.
      for (const { delimiter, strip } of heredocs.splice(0)) {
        while (i < command.length) {
          const end = command.indexOf('\n', i);
          const line = command.slice(i, end === -1 ? undefined : end);
          i = end === -1 ? command.length : end + 1;
          if ((strip ? line.replace(/^\t+/u, '') : line) === delimiter) break;
        }
      }
      continue;
    }
    if (/\s/u.test(char)) {
      finish();
      i++;
      continue;
    }
    if (char === '#' && !word) {
      const end = command.indexOf('\n', i);
      i = end === -1 ? command.length : end;
      continue;
    }
    if (char === '<' && command.startsWith('<<', i) && command[i + 2] !== '<') {
      finish();
      const heredoc = /^<<(-?)[ \t]*(['"]?)([A-Za-z0-9_.-]+)\2/u.exec(command.slice(i));
      if (heredoc) {
        heredocs.push({ delimiter: heredoc[3]!, strip: heredoc[1] === '-' });
        i += heredoc[0].length;
        continue;
      }
    }
    if (';&|()<>'.includes(char)) {
      finish();
      words.push({ segments: [{ quote: 'none', raw: char, start: i }], operator: true });
      i++;
      continue;
    }
    if (char === '\\' && command[i + 1] === '\n') {
      // Line continuation joins the lines without ending the command.
      finish();
      i += 2;
      continue;
    }
    if (char === '\\') {
      append('none', command.slice(i, i + 2), i);
      i += 2;
      continue;
    }
    if (char === "'" || (char === '$' && command[i + 1] === "'")) {
      const quote: QuotedShell = char === "'" ? 'single' : 'ansi';
      const start = quote === 'single' ? i + 1 : i + 2;
      let end = start;
      while (end < command.length && command[end] !== "'")
        end += quote === 'ansi' && command[end] === '\\' ? 2 : 1;
      if (end >= command.length) return { words, open: { quote, at: i } };
      append(quote, command.slice(start, end), start);
      i = end + 1;
      continue;
    }
    if (char === '"') {
      let end = i + 1;
      while (end < command.length && command[end] !== '"') end += command[end] === '\\' ? 2 : 1;
      if (end >= command.length) return { words, open: { quote: 'double', at: i } };
      append('double', command.slice(i + 1, end), i + 1);
      i = end + 1;
      continue;
    }
    append('none', char, i);
    i++;
  }
  finish();
  return { words };
}

function shellProblems(command: string): ShellProblem[] {
  const { words, open } = scanShell(command);
  if (open) {
    const before = command.slice(0, open.at);
    const line = before.split('\n').length;
    const column = open.at - before.lastIndexOf('\n');
    return [
      {
        code: 'recipe.command_unbalanced_quote',
        message: `unterminated ${QUOTE_NAMES[open.quote]} opened at line ${line}, column ${column} (${JSON.stringify(command.slice(open.at, open.at + 40))}). ${QUOTE_FIXES[open.quote]}`,
      },
    ];
  }
  const problems: ShellProblem[] = [];
  for (const start of commandStarts(words)) {
    let index = start;
    // Leading assignments (`NAME=value node …`) precede the program.
    while (index < words.length && isAssignment(words[index]!)) index++;
    if (!isNodeExecutable(words[index])) continue;
    for (let next = index + 1; next < words.length && !words[next]!.operator; next++) {
      const flag = plainText(words[next]!);
      // Node's own options end at the script path; later flags belong to the script.
      if (flag === undefined || !flag.startsWith('-')) break;
      if (NODE_VALUE_OPTIONS.has(flag)) {
        next++;
        continue;
      }
      if (!/^(?:-e|--eval|-p|--print|-pe)$/u.test(flag)) continue;
      const payload = words[next + 1];
      const problem = payload && !payload.operator ? evalPayloadProblem(flag, payload) : undefined;
      if (problem) problems.push(problem);
      break;
    }
  }
  return problems;
}

/** Node options whose value is the next word when written without `=`. */
const NODE_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '-C',
  '--conditions',
  '--input-type',
  '--env-file',
  '--env-file-if-exists',
  '--title',
]);

/** Word indexes where a simple command begins: the start, and after `;`, `&`, `|`, `(` or a newline. */
function commandStarts(words: readonly ShellWord[]): number[] {
  const starts: number[] = [];
  let atStart = true;
  for (const [index, word] of words.entries()) {
    if (word.operator) {
      atStart = [';', '&', '|', '(', '\n'].includes(word.segments[0]!.raw);
      continue;
    }
    if (atStart) starts.push(index);
    atStart = false;
  }
  return starts;
}

/** `NAME=value`: the unquoted `NAME=` prefix decides, whatever the value is quoted or expanded as. */
function isAssignment(word: ShellWord): boolean {
  const first = word.segments[0];
  return !word.operator && first?.quote === 'none' && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(first.raw);
}

function isNodeExecutable(word: ShellWord | undefined): boolean {
  const text = word && plainText(word);
  return text !== undefined && /(?:^|\/)node$/u.test(text);
}

/** Unquoted text of a word made only of literal characters; undefined when quoted or expanded. */
function plainText(word: ShellWord): string | undefined {
  if (word.operator || word.segments.some((segment) => segment.quote !== 'none')) return undefined;
  const raw = word.segments.map((segment) => segment.raw).join('');
  return /[$`\\]/u.test(raw) ? undefined : raw;
}

function evalPayloadProblem(flag: string, payload: ShellWord): ShellProblem | undefined {
  const { segments } = payload;
  // '\'' is the one way to put a literal single quote inside a single-quoted payload.
  const split = segments.findIndex(
    (segment, index) =>
      index > 0 &&
      segment.quote === 'none' &&
      segments[index - 1]!.quote === 'single' &&
      segment.raw !== "\\'",
  );
  const source = payloadValue(payload);
  const syntax = source === undefined ? undefined : javascriptSyntaxError(source, flag);
  const reopened = split > 0 && segments[split + 1]?.quote === 'single';
  if (split > 0 && (syntax || reopened)) {
    return {
      code: 'recipe.command_eval_payload',
      message: `node ${flag} payload ends its single quote before ${JSON.stringify(segments[split]!.raw)} at offset ${segments[split]!.start}, so node receives ${source === undefined ? 'a split payload' : JSON.stringify(source.slice(0, 120))}${syntax ? ` (${syntax})` : ''}. Use double quotes inside the JavaScript, or write a literal single quote as '\\''.`,
    };
  }
  return syntax
    ? {
        code: 'recipe.command_eval_payload',
        message: `node ${flag} payload is not valid JavaScript after shell quoting (${syntax}): ${JSON.stringify(source!.slice(0, 120))}.`,
      }
    : undefined;
}

/** The argument node receives; undefined when it depends on a shell expansion. */
function payloadValue(word: ShellWord): string | undefined {
  let value = '';
  for (const segment of word.segments) {
    if (segment.quote === 'single') value += segment.raw;
    else if (segment.quote === 'ansi' || /[$`]/u.test(segment.raw)) return undefined;
    else if (segment.quote === 'double') value += segment.raw.replace(/\\([$`"\\\n])/gu, '$1');
    else value += segment.raw.replace(/\\(.)/gsu, '$1');
  }
  return value;
}

/** Compile without running. Module syntax and top-level await are accepted. */
function javascriptSyntaxError(source: string, flag: string): string | undefined {
  // Recipe templates resolve before the shell runs; any value keeps the surrounding syntax.
  const code = source.replace(/\{\{[^}]*\}\}/gu, '0');
  if (/^\s*(?:import|export)\s/mu.test(code)) return undefined;
  const candidates =
    flag === '-e' || flag === '--eval'
      ? [code, `(async () => {\n${code}\n})`]
      : [`(${code}\n)`, code];
  let message = '';
  for (const candidate of candidates) {
    try {
      new Script(candidate, { filename: 'node-eval-payload.js' });
      return undefined;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      message ||= error.message;
    }
  }
  return message;
}

interface LintCommandOptions {
  actionManifest?: string;
  taskDir?: string;
  library: string[];
  json?: boolean;
}

export function registerLintCommand(program: Command): void {
  program
    .command('lint')
    .description(
      'Check a recipe without running it: schema, manifest actions, task claims and command quoting',
    )
    .argument('<recipe>', 'Path to recipe.json')
    .option('--action-manifest <manifest>', 'Runner action manifest JSON')
    .option('--task-dir <dir>', 'Task whose registered criteria proofTargets must match')
    .option(
      '--library <entry>',
      'Recipe library source as name=path or path (repeatable; earlier wins)',
      (value: string, previous: string[]) => [...previous, value],
      [] as string[],
    )
    .option('--json', 'Print the lint result as JSON')
    .action(async (recipePath: string, options: LintCommandOptions) => {
      const librarySources = await resolveRecipeLibrarySources({
        cliEntries: options.library,
        recipePath,
      });
      const result = await lintRecipe({
        recipePath,
        actionManifestPath: options.actionManifest,
        taskDir: options.taskDir,
        librarySources,
      });
      if (options.json) console.log(JSON.stringify(result, null, 2));
      else console.log(formatRecipeLintResult(result));
      if (result.status === 'invalid') process.exitCode = 1;
    });
}

export function formatRecipeLintResult(result: RecipeValidationResult): string {
  return [
    `Recipe lint: ${result.status === 'valid' ? 'pass' : 'fail'} (${result.summary.errors} errors, ${result.summary.warnings} warnings)`,
    ...result.findings.map(
      (finding) => `- ${finding.severity} ${finding.code} ${finding.path}: ${finding.message}`,
    ),
  ].join('\n');
}
