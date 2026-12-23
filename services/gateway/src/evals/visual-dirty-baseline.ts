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
const ERROR_KEY = /error|exception|stack|crash/i;

/** Error lines of a log and the stack frames directly below them. */
function crashLines(text: string): string[] {
  const lines: string[] = [];
  let inCrash = false;
  // JSON strings embedded in a log line keep their newlines escaped.
  for (const line of text.replaceAll('\\n', '\n').split('\n')) {
    inCrash = ERROR_LINE.test(line) || (inCrash && STACK_LINE.test(line));
    if (inCrash) lines.push(line);
  }
  return lines;
}

/** Strings under an error-like key, plus crash lines from any other string. */
function jsonCrashText(value: unknown, underError = false): string[] {
  if (typeof value === 'string') return underError ? [value] : crashLines(value);
  if (Array.isArray(value)) return value.flatMap((item) => jsonCrashText(item, underError));
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    jsonCrashText(item, underError || ERROR_KEY.test(key)),
  );
}

export function crashText(content: string, json: unknown): string {
  return (json === undefined ? crashLines(content) : jsonCrashText(json)).join('\n');
}

/** The first patch symbol a baseline crash names, which the unpatched build cannot contain. */
export function patchSymbolInCrash(text: string, symbols: ReadonlySet<string>): string | undefined {
  for (const [name] of text.matchAll(IDENTIFIER)) if (symbols.has(name)) return name;
  return undefined;
}
