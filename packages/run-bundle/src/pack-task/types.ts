/** The scrub every packed text passes; the CLI supplies `taskScrubber` of the trace scrubber. */
export interface PackTaskScrubber {
  /** `refused` names the rule that stops the pack, never the value it matched. */
  text(content: string, kind: 'json' | 'jsonl' | 'text'): { text: string; refused?: string };
  name(name: string): { text: string; refused?: string };
}

/** Whether a value the archive must hold as it is contains a credential or a private name. */
export function isPrivateName(scrubber: PackTaskScrubber, name: string): boolean {
  const { text, refused } = scrubber.name(name);
  return refused !== undefined || text !== name;
}

/** Messages name a rule and a scrubbed path, never the text that matched. */
export function refusePack(message: string): never {
  throw Object.assign(new Error(`Refusing to pack: ${message}`), { code: 'PACK_TASK_REFUSED' });
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    // The parser's own message quotes the input, so the caller reports the file instead.
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** UTF-8 text, or undefined for binary content. */
export function decodeText(bytes: Buffer): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    // `fatal` reports invalid UTF-8 as a TypeError: the file is binary.
    if (error instanceof TypeError) return undefined;
    throw error;
  }
}
