// Records keep credential names, never their values. Only real credential
// values are replaced: a secret-looking value assigned to a credential name, a
// known provider token shape anywhere in text, or the password in a URL.

export const REDACTED_CREDENTIAL = '[REDACTED]';

/** The suffix that marks a credential, e.g. LITELLM_API_KEY, GH_TOKEN or GITHUB_PAT. Names that
 * only end near one (API_KEY_INDEX, KEY_ID, MAX_TOKENS, GIT_CONFIG_KEY_0) are not credentials. */
const CREDENTIAL_NAME = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PAT|CREDENTIALS)$/;

/** Provider token shapes, redacted wherever they occur. */
const PROVIDER_TOKEN = new RegExp(
  '(?<![A-Za-z0-9_-])(?:' +
    [
      'sk-ant-[A-Za-z0-9_-]{16,}',
      'sk-[A-Za-z0-9_-]{17,}',
      'gh[pos]_[A-Za-z0-9]{20,}',
      'github_pat_[A-Za-z0-9_]{20,}',
      'ATATT[A-Za-z0-9_=-]{20,}',
      'xox[bp]-[A-Za-z0-9-]{10,}',
      'AKIA[0-9A-Z]{16}(?![0-9A-Z])',
      'glpat-[A-Za-z0-9_-]{20,}',
      'npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])',
      'AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])',
      'hf_[A-Za-z0-9]{30,}',
      'xai-[A-Za-z0-9]{20,}',
      'fw_[A-Za-z0-9]{20,}',
    ].join('|') +
    ')',
  'g',
);
const PROVIDER_TOKEN_VALUE = new RegExp(`^${PROVIDER_TOKEN.source}$`);
/** The password in a URL's user info, matched on one decoded shell word, e.g.
 * postgres://app:<password>@db/app. User info ends at the authority: a `/`, `?` or `#` before the
 * `@` means the `@` is in the path, query or fragment (https://host:8443?email=ops@example.net has
 * no password). Like a URL parser, it ends at the last `@` there, so a password pasted with a raw
 * `@` goes whole. Quotes are already decoded, so an apostrophe is an ordinary character. */
const URL_PASSWORD = /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/?#@"]*:([^\s/?#"]+)@/gi;
/** A whole `$NAME` or `${NAME}` shell reference. */
const SHELL_REFERENCE = /^\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})$/;
/** A repo slug or file path such as org/repo or ~/dir/file. */
const SLUG_OR_PATH = /^[~.]?\/?[\w.-]+(?:\/[\w.-]+)+\/?$/;

// NAME=value, NAME: value or "NAME": "value" with a literal value: shellQuote's
// '…'\''…' form, a quoted string without expansions, or a bare word. A `$NAME`
// reference is not a value.
const ASSIGNMENT =
  /(?<![A-Za-z0-9_$])(["']?)([A-Z_][A-Z0-9_]*)\1(=|[ \t]*:[ \t]*)('[^']*'(?:\\''[^']*')*|"(?:[^"\\$`]|\\.)*"|[^\s;&|()<>'"`$\\,}\]]+)/g;

export function isCredentialName(name: string): boolean {
  return /^[A-Z_][A-Z0-9_]*$/.test(name) && CREDENTIAL_NAME.test(name);
}

function unquote(value: string): string {
  if (value.startsWith("'")) return value.slice(1, -1).replaceAll(`'\\''`, "'");
  if (value.startsWith('"')) return value.slice(1, -1).replace(/\\(.)/g, '$1');
  return value;
}

/** Names that only ever hold a credential, e.g. DB_PASSWORD or WEBHOOK_SECRET. */
const STRONG_CREDENTIAL_NAME = /(?:^|_)(?:SECRET|PASSWORD|PASSWD)$/;

/**
 * True for a literal that looks like a secret: a provider shape, or 16+ characters mixing at least
 * two of lowercase, uppercase and digits. Under a `_SECRET`/`_PASSWORD`/`_PASSWD` name any 12+
 * character value counts, internal spaces included, so single-case passwords and spaced
 * passphrases are caught. References, placeholders such as `local`, numbers, URLs and single-case
 * slugs such as `metamask-extension` or `org/repo` are not secrets. A `literal` value came from
 * single quotes, so a `$` in it is text, not a reference.
 */
export function isSecretValue(value: string, name = '', { literal = false } = {}): boolean {
  if (PROVIDER_TOKEN_VALUE.test(value)) return true;
  if ((!literal && value.includes('$')) || SLUG_OR_PATH.test(value)) return false;
  if (STRONG_CREDENTIAL_NAME.test(name))
    return (
      value.length >= 12 &&
      !/^\s|\s$|[^\S ]/.test(value) &&
      !/^\d+$/.test(value) &&
      !/^[a-z][\w+.-]*:\/\//i.test(value)
    );
  if (/\s/.test(value)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /\d/].filter((pattern) => pattern.test(value)).length;
  return value.length >= 16 && classes >= 2;
}

type Quoting = 'none' | 'single' | 'double' | 'ansi';

/** A shell word as the shell decodes it, with each character's source span and quoting. */
interface ShellWord {
  text: string;
  start: number[];
  end: number[];
  quoting: Quoting[];
  /** Whether the character is an unescaped `$` the shell expands (unquoted or double-quoted). */
  expands: boolean[];
}

const ANSI_ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r' };

/**
 * Splits text into words at unquoted characters that match `boundary` and decodes single quotes,
 * double quotes, `$'…'` and backslash escapes the way a shell does; an unterminated quote runs to
 * the end.
 */
function shellWords(source: string, boundary: RegExp): ShellWord[] {
  const words: ShellWord[] = [];
  let word: ShellWord = { text: '', start: [], end: [], quoting: [], expands: [] };
  const add = (char: string, start: number, end: number, quoting: Quoting, expands = false) => {
    word.text += char;
    word.start.push(start);
    word.end.push(end);
    word.quoting.push(quoting);
    word.expands.push(expands);
  };
  const quoted = (from: number, quoting: Quoting): number => {
    let i = from;
    while (i < source.length && source[i] !== (quoting === 'double' ? '"' : "'")) {
      const next = source[i + 1] ?? '';
      const escaped =
        source[i] === '\\' &&
        ((quoting === 'double' && '$`"\\\n'.includes(next)) || (quoting === 'ansi' && next));
      if (escaped) {
        add(quoting === 'ansi' ? (ANSI_ESCAPES[next] ?? next) : next, i, i + 2, quoting);
        i += 2;
      } else {
        add(source[i], i, i + 1, quoting, quoting === 'double' && source[i] === '$');
        i += 1;
      }
    }
    return i + 1;
  };
  let i = 0;
  let paramDepth = 0;
  while (i < source.length) {
    const char = source[i];
    if ((paramDepth > 0 ? PROSE_BOUNDARY : boundary).test(char)) {
      if (word.text) words.push(word);
      word = { text: '', start: [], end: [], quoting: [], expands: [] };
      i += 1;
    } else if (char === '\\') {
      if (i + 1 < source.length) add(source[i + 1], i, i + 2, 'none');
      i += 2;
    } else if (char === "'") i = quoted(i + 1, 'single');
    else if (char === '"') i = quoted(i + 1, 'double');
    else if (char === '$' && source[i + 1] === "'") i = quoted(i + 2, 'ansi');
    else if (char === '$' && source[i + 1] === '{') {
      paramDepth += 1;
      add(char, i, i + 1, 'none', true);
      add('{', i + 1, i + 2, 'none');
      i += 2;
    } else if (char === '}' && paramDepth > 0) {
      paramDepth -= 1;
      add(char, i, i + 1, 'none');
      i += 1;
    } else {
      add(char, i, i + 1, 'none', char === '$');
      i += 1;
    }
  }
  if (word.text) words.push(word);
  return words;
}

/**
 * The source edit that replaces decoded characters [from, to) of a word. When both ends share a
 * quoting, the whole source span goes, so `'pa'\''ss'` becomes `'[REDACTED]'`; otherwise the
 * quote characters between them stay, so the line keeps its quoting.
 */
function wordEdit(source: string, word: ShellWord, from: number, to: number) {
  const start = word.start[from];
  const end = word.end[to - 1];
  let text = REDACTED_CREDENTIAL;
  if (word.quoting[from] !== word.quoting[to - 1])
    for (let k = from; k < to - 1; k += 1) text += source.slice(word.end[k], word.start[k + 1]);
  return { start, end, text };
}

/** Where an unquoted word ends. Prose (and unquoted `${...}` expansions) only end at whitespace. */
const PROSE_BOUNDARY = /\s/;
const COMMAND_BOUNDARY = /[\s;&|()<>]/;

/**
 * Replaces credential values in text. With `shellCommand`, the text is one shell line, whose
 * unquoted operators end a URL as they do in the shell; otherwise it may be prose or JSON.
 */
export function redactCommandCredentials(
  command: string,
  { shellCommand = false } = {},
): { text: string; count: number } {
  let count = 0;
  const assigned = command.replace(
    ASSIGNMENT,
    (match, quote: string, name: string, separator: string, value: string) => {
      // Only a single-quoted value can hold a `$`, and there it is literal text.
      const literal = value.startsWith("'");
      if (!isCredentialName(name) || !isSecretValue(unquote(value), name, { literal }))
        return match;
      count += 1;
      const marker =
        separator === '=' || !/^["']/.test(value)
          ? REDACTED_CREDENTIAL
          : `${value[0]}${REDACTED_CREDENTIAL}${value[0]}`;
      return `${quote}${name}${quote}${separator}${marker}`;
    },
  );
  const tokenless = assigned.replace(PROVIDER_TOKEN, () => {
    count += 1;
    return REDACTED_CREDENTIAL;
  });
  const edits: Array<{ start: number; end: number; text: string }> = [];
  // Every stored command passes here when its run loads; without an `@` there is no user info.
  const boundary = shellCommand ? COMMAND_BOUNDARY : PROSE_BOUNDARY;
  for (const word of tokenless.includes('@') ? shellWords(tokenless, boundary) : [])
    for (const match of word.text.matchAll(URL_PASSWORD)) {
      const password = match[1];
      const to = match.index + match[0].length - 1;
      const from = to - password.length;
      // A whole `$NAME` reference the shell expands is not a value; a `$` anywhere else is
      // literal text. A redacted marker is already safe.
      const reference = SHELL_REFERENCE.test(password) && word.expands[from];
      if (reference || password === REDACTED_CREDENTIAL) continue;
      edits.push(wordEdit(tokenless, word, from, to));
    }
  let text = tokenless;
  for (const edit of edits.reverse())
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  count += edits.length;
  return { text, count };
}

/** A key in any case or style (accessToken, access_token, "api_key", password) assigned a literal
 * with `=` or `:`, as in JS, JSON, YAML, query strings and form bodies. */
const KEYED_LITERAL =
  /(?<![\w$])(["']?)([A-Za-z][\w-]*)\1[ \t]*[=:][ \t]*('[^'\n]*'|"(?:[^"\\\n]|\\.)*"|`[^`$\n]*`|[^\s&;,'"`)}\]]+)/g;
/** An HTTP bearer credential: a token of 16+ characters holding a digit or a dot. */
const BEARER_LITERAL = /\bbearer[ \t]+(?=[\w.~+/=-]*[\d.])[\w.~+/=-]{16,}/i;
/** A PEM private key block header (PKCS#8, RSA, EC, OpenSSH, encrypted). */
const PRIVATE_KEY_BLOCK = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;

/** accessToken, APIKey and client-secret become ACCESS_TOKEN, API_KEY and CLIENT_SECRET. */
function credentialKey(name: string): string {
  return name
    .replace(/([a-z\d])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replaceAll('-', '_')
    .toUpperCase();
}

/** A quoted literal without its quotes; a double-quoted one also has its escapes decoded. */
function unquoteLiteral(value: string): string {
  if (value.startsWith('"')) return value.slice(1, -1).replace(/\\(.)/g, '$1');
  return /^['`]/.test(value) ? value.slice(1, -1) : value;
}

/** Values nested deeper than this are not scanned again. */
const MAX_LITERAL_DEPTH = 4;

/**
 * True when text holds a literal credential in any key casing, with the same name and value rules
 * as redaction. References (`$ACCESS_TOKEN`) and placeholders such as `ok` or `local` are not.
 * Quoted values and unquoted URLs are scanned in turn, so a form body, escaped JSON or query string
 * inside code (`body: 'access_token=…'`, `url: https://host/x?client_secret=…`) still counts.
 */
export function containsCredentialLiteral(text: string, depth = 0): boolean {
  if (redactCommandCredentials(text).count > 0 || BEARER_LITERAL.test(text)) return true;
  if (PRIVATE_KEY_BLOCK.test(text)) return true;
  for (const [, , key, value] of text.matchAll(KEYED_LITERAL)) {
    const name = credentialKey(key);
    // A bare `key` names map entries and list keys in recipes, not a credential.
    const isCredential = name !== 'KEY' && (isCredentialName(name) || name === 'BEARER');
    // Unquoted, an identifier path such as session.accessToken is an expression, not a value.
    const isValue = /^["'`]/.test(value) || !/^[A-Za-z_$][A-Za-z_$.]*$/.test(value);
    const options = { literal: value.startsWith("'") };
    if (isCredential && isValue && isSecretValue(unquoteLiteral(value), name, options)) return true;
    // Scan the value for its own assignments, e.g. a form body or a URL's query string. The
    // depth bound keeps a long `a=a=a=…` run linear.
    const inner = unquoteLiteral(value);
    const nested = depth < MAX_LITERAL_DEPTH && inner.length < text.length;
    if (nested && /[=:]|\bbearer\b/i.test(inner) && containsCredentialLiteral(inner, depth + 1))
      return true;
  }
  return false;
}

/** Step output fields that hold shell command lines. */
export const COMMAND_OUTPUT_KEYS = ['launchCommand', 'cliCommand', 'failedCommand'] as const;

/** Redacts command fields of a step's outputs in place; returns the number of values replaced. */
export function redactStepOutputCommands(outputs: Record<string, unknown> | undefined): number {
  let count = 0;
  for (const key of COMMAND_OUTPUT_KEYS) {
    const value = outputs?.[key];
    if (typeof value !== 'string') continue;
    const redacted = redactCommandCredentials(value, { shellCommand: true });
    if (redacted.count) outputs![key] = redacted.text;
    count += redacted.count;
  }
  return count;
}
