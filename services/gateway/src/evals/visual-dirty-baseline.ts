import { isRecord } from '@farmslot/protocol';

/** Names every UI codebase already uses, so a crash naming one says nothing about the patch. */
const COMMON_NAMES = new Set(
  (
    'catch constructor default else function render return switch while with await yield ' +
    'handler callback onPress onClick onChange onSubmit onClose onError mount update setup ' +
    'describe test expect beforeEach afterEach init main start stop open close send fetch load ' +
    'anonymous Object Array Promise Error String Number Function undefined null'
  ).split(' '),
);
const MIN_NAME_LENGTH = 4;

/** Runtime declarations only: a type or a local variable never names a stack frame. */
const DECLARATIONS = [
  /\b(?:async\s+)?function\s*\*?\s*([\w$]+)/g,
  /\b(?:class|enum|func|fun|def)\s+([\w$]+)/g,
  /^(?:export\s+)?(?:const|let|var)\s+([\w$]+)/g,
  /\b(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[\w$]+\s*=>|(?:React\.)?(?:useCallback|useMemo|memo|forwardRef)\b)/g,
  /^\s+(?:(?:public|private|protected|static|async|override|get|set)\s+)*(#?[\w$]+)\s*\([^)]*\)\s*(?::[^{]+)?\{\s*$/g,
  /^\s+(?:(?:public|private|protected|static|readonly)\s+)*(#?[\w$]+)\s*(?::[^=]+)?[=:]\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>)/g,
];

const IDENTIFIER = /[A-Za-z_$][\w$]*/g;

/** Identifiers a patch declares and that none of its removed or unchanged lines already use. */
export function newlyDeclaredSymbols(diffText: string): Set<string> {
  const declared = new Set<string>();
  const existing = new Set<string>();
  let inHunk = false;
  for (const line of diffText.split('\n')) {
    if (line.startsWith('diff --git ')) inHunk = false;
    else if (line.startsWith('@@')) {
      inHunk = true;
      // The hunk header repeats the enclosing declaration, which predates the patch.
      for (const [name] of line.replace(/^@@.*?@@/, '').matchAll(IDENTIFIER)) existing.add(name);
    } else if (!inHunk) continue;
    else if (line.startsWith('+')) {
      for (const pattern of DECLARATIONS)
        for (const match of line.slice(1).matchAll(pattern))
          declared.add(match[1].replace(/^#/, ''));
    } else for (const [name] of line.slice(1).matchAll(IDENTIFIER)) existing.add(name);
  }
  return new Set(
    [...declared].filter(
      (name) => name.length >= MIN_NAME_LENGTH && !COMMON_NAMES.has(name) && !existing.has(name),
    ),
  );
}

const ERROR_LINE =
  /\b(?:[A-Z]\w*)?(?:Error|Exception)\b|\b(?:FATAL|Fatal|Uncaught|Unhandled|panic)\b/;
const STACK_LINE = /^\s*(?:at\s|in\s+[\w$]+\s*\(|#\d+\s|[\w$.<>/]+@\S+:\d+|\S+\s\([^)]*:\d+:\d+\))/;
const STACK_KEY = /stack/i;
/** An expectation talks about the screen in ordinary words, some of which are also identifiers. */
const ASSERTION = /\bassert|\bexpect/i;
const MISSING_NAME =
  /([\w$]+) is not (?:defined|a function|a constructor)|(?:find variable: |Property ')([\w$]+)/g;

/** Error lines of a log and the stack frames directly below them. */
function crashLines(text: string, startsInCrash = false): string[] {
  const lines: string[] = [];
  let inCrash = startsInCrash;
  // JSON strings embedded in a log line keep their newlines escaped.
  for (const line of text.replaceAll('\\n', '\n').split('\n')) {
    inCrash = ERROR_LINE.test(line) || (inCrash && STACK_LINE.test(line));
    if (inCrash) lines.push(line);
  }
  return lines;
}

const ERROR_NAME = /^\w*(?:Error|Exception)$/;

/** A serialized error splits what a log prints as `ReferenceError: x is not defined`. */
function errorHeadline({ name, message }: Record<string, unknown>): string[] {
  return typeof name === 'string' && ERROR_NAME.test(name) && typeof message === 'string'
    ? crashLines(`${name}: ${message}`)
    : [];
}

function jsonCrashLines(value: unknown, inStack = false): string[] {
  if (typeof value === 'string') return crashLines(value, inStack);
  if (Array.isArray(value)) return value.flatMap((item) => jsonCrashLines(item, inStack));
  if (!isRecord(value)) return [];
  return [
    ...errorHeadline(value),
    ...Object.entries(value).flatMap(([key, item]) =>
      jsonCrashLines(item, inStack || STACK_KEY.test(key)),
    ),
  ];
}

/** The identifiers one crash line refers to as code. */
function codeNames(line: string): string[] {
  // The rest of a frame is its file path, whose words are not symbols.
  if (STACK_LINE.test(line)) return line.split(/[(@]/, 1)[0].match(IDENTIFIER) ?? [];
  if (ASSERTION.test(line)) return [];
  const missing = [...line.matchAll(MISSING_NAME)].map((match) => match[1] ?? match[2]);
  // In a sentence only a compound name like `toSafeAmount` is surely an identifier.
  const compound = (line.match(IDENTIFIER) ?? []).filter((name) => /[a-z\d][A-Z]|\w_\w/.test(name));
  return [...missing, ...compound];
}

/** The first patch symbol a baseline crash names, which the unpatched build cannot contain. */
export function patchSymbolInCrash(
  text: string,
  json: unknown,
  symbols: ReadonlySet<string>,
): string | undefined {
  const lines = json === undefined ? crashLines(text) : jsonCrashLines(json);
  for (const line of lines) for (const name of codeNames(line)) if (symbols.has(name)) return name;
  return undefined;
}
