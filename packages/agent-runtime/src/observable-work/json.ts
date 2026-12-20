import { invalid } from './errors.js';

// Observable Work Spec v1 §2.3. JSON.parse keeps the last duplicate key and accepts lone surrogates
// and control escapes, so the bytes are read by a parser that refuses them.

export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
export interface JsonObject {
  [key: string]: JsonValue;
}

export const MAX_SNAPSHOT_BYTES = 16_384;
export const MAX_SNAPSHOT_DEPTH = 8;

const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
/** Whether a JSON number is whole as written. Number() would round a tiny fraction away first. */
function isWholeLiteral(literal: string): boolean {
  const [, whole = '', fraction = '', exponent = '0'] =
    /^-?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(literal) ?? [];
  const significant = `${whole}${fraction}`.replace(/0+$/, '');
  const trailingZeros = whole.length + fraction.length - significant.length;
  return significant === '' || fraction.length - Number(exponent) <= trailingZeros;
}

const ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Why a string cannot appear in a snapshot, or null. */
export function textIssue(value: string): string | null {
  if (/\p{Cc}/u.test(value)) return 'contains a control character';
  return /\p{Cs}/u.test(value) ? 'contains invalid Unicode' : null;
}

class StrictParser {
  private offset = 0;

  constructor(private readonly text: string) {}

  document(): JsonValue {
    const value = this.value(0, '');
    this.space();
    if (this.offset !== this.text.length) this.fail('unexpected text after the document');
    return value;
  }

  private fail(reason: string): never {
    throw invalid(`Invalid JSON at character ${this.offset}: ${reason}`);
  }

  private space(): void {
    while (' \t\n\r'.includes(this.text[this.offset] ?? 'x')) this.offset += 1;
  }

  private take(token: string): boolean {
    if (!this.text.startsWith(token, this.offset)) return false;
    this.offset += token.length;
    return true;
  }

  /** `path` is the dotted key path; `cost.usd` is the one number that may have a fraction. */
  private value(depth: number, path: string): JsonValue {
    this.space();
    const char = this.text[this.offset];
    if (char === '{' || char === '[') {
      if (depth >= MAX_SNAPSHOT_DEPTH)
        this.fail(`more than ${MAX_SNAPSHOT_DEPTH} nested containers`);
      this.offset += 1;
      return char === '{' ? this.object(depth + 1, path) : this.array(depth + 1, path);
    }
    if (char === '"') return this.string();
    if (this.take('true')) return true;
    if (this.take('false')) return false;
    if (this.take('null')) return null;
    return this.number(path);
  }

  private object(depth: number, path: string): JsonObject {
    const result: JsonObject = {};
    this.space();
    if (this.take('}')) return result;
    for (;;) {
      this.space();
      if (this.text[this.offset] !== '"') this.fail('expected a quoted key');
      const key = this.string();
      if (Object.hasOwn(result, key)) this.fail(`duplicate key ${JSON.stringify(key)}`);
      this.space();
      if (!this.take(':')) this.fail('expected ":"');
      const value = this.value(depth, path ? `${path}.${key}` : key);
      // Plain assignment would set the prototype for a key named __proto__.
      Object.defineProperty(result, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      this.space();
      if (this.take('}')) return result;
      if (!this.take(',')) this.fail('expected "," or "}"');
    }
  }

  private array(depth: number, path: string): JsonValue[] {
    const result: JsonValue[] = [];
    this.space();
    if (this.take(']')) return result;
    for (;;) {
      result.push(this.value(depth, `${path}[]`));
      this.space();
      if (this.take(']')) return result;
      if (!this.take(',')) this.fail('expected "," or "]"');
    }
  }

  private string(): string {
    this.offset += 1;
    let result = '';
    for (;;) {
      const char = this.text[this.offset];
      if (char === undefined) this.fail('unterminated string');
      this.offset += 1;
      if (char === '"') break;
      result += char === '\\' ? this.escape() : char;
    }
    const issue = textIssue(result);
    if (issue) this.fail(`a string ${issue}`);
    return result;
  }

  private escape(): string {
    const char = this.text[this.offset] ?? '';
    this.offset += 1;
    if (char === 'u') {
      const hex = this.text.slice(this.offset, this.offset + 4);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail('invalid \\u escape');
      this.offset += 4;
      return String.fromCharCode(Number.parseInt(hex, 16));
    }
    if (!Object.hasOwn(ESCAPES, char)) this.fail('invalid escape');
    return ESCAPES[char]!;
  }

  private number(path: string): number {
    NUMBER.lastIndex = this.offset;
    const match = NUMBER.exec(this.text);
    if (!match) this.fail('expected a value');
    const value = Number(match[0]);
    if (path !== 'cost.usd') {
      if (!isWholeLiteral(match[0])) this.fail('a number is not an integer');
      if (!Number.isSafeInteger(value)) this.fail('an integer is outside the safe range');
    } else if (!Number.isFinite(value)) this.fail('a number is out of range');
    this.offset += match[0].length;
    return value;
  }
}

/** One JSON object from raw bytes, within every §2.3 limit. */
export function parseStrictJsonObject(bytes: Uint8Array): JsonObject {
  if (bytes.byteLength > MAX_SNAPSHOT_BYTES)
    throw invalid(`The document is larger than ${MAX_SNAPSHOT_BYTES} bytes`);
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
    throw invalid('The document starts with a byte order mark');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    throw invalid(`The document is not valid UTF-8: ${String(error)}`);
  }
  const value = new StrictParser(text).document();
  if (!isJsonObject(value)) throw invalid('The document is not one JSON object');
  return value;
}
