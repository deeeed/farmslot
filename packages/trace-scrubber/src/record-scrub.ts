// Credential values in stored JSON records, replaced in place: names stay, values go.
import {
  COMMAND_OUTPUT_KEYS,
  isCredentialName,
  isSecretValue,
  redactCommandCredentials,
  REDACTED_CREDENTIAL,
} from '@farmslot/protocol';

function scrubValue(
  value: unknown,
  at: string,
  fields: Map<string, number>,
  shellCommand = false,
): { value: unknown; count: number } {
  if (typeof value === 'string') {
    const { text, count } = redactCommandCredentials(value, { shellCommand });
    if (count) fields.set(at, (fields.get(at) ?? 0) + count);
    return { value: text, count };
  }
  if (!value || typeof value !== 'object') return { value, count: 0 };
  let count = 0;
  const entries = Array.isArray(value) ? value.entries() : Object.entries(value);
  for (const [key, child] of entries) {
    const childAt = Array.isArray(value) ? `${at}[${key}]` : `${at}.${key}`;
    let next: unknown;
    if (
      typeof key === 'string' &&
      isCredentialName(key) &&
      typeof child === 'string' &&
      isSecretValue(child, key)
    ) {
      // An environment map: { LITELLM_API_KEY: '…' }.
      next = REDACTED_CREDENTIAL;
      fields.set(childAt, (fields.get(childAt) ?? 0) + 1);
      count += 1;
    } else {
      const isCommand = COMMAND_OUTPUT_KEYS.some((name) => name === key);
      const scrubbed = scrubValue(child, childAt, fields, isCommand);
      next = scrubbed.value;
      count += scrubbed.count;
    }
    (value as Record<string | number, unknown>)[key] = next;
  }
  return { value, count };
}

/** Returns the scrubbed text and its findings, or null when the text is not JSON. */
export function scrubRecordText(
  raw: string,
  jsonLines: boolean,
): { text: string; fields: string[]; values: number } | null {
  const fields = new Map<string, number>();
  let values = 0;
  const scrubDocument = (source: string, at: string): string => {
    const document: unknown = JSON.parse(source);
    const scrubbed = scrubValue(document, at, fields);
    values += scrubbed.count;
    if (!scrubbed.count) return source;
    const indent = /^[[{]\r?\n( +)/u.exec(source)?.[1]?.length ?? 0;
    return JSON.stringify(scrubbed.value, null, indent) + (/\n$/u.test(source) ? '\n' : '');
  };
  try {
    const text = jsonLines
      ? raw
          .split('\n')
          .map((line, index) => (line.trim() ? scrubDocument(line, `[line ${index + 1}]`) : line))
          .join('\n')
      : scrubDocument(raw, '$');
    return { text, fields: [...fields.keys()], values };
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}
