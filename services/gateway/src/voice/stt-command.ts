import { VoiceSttHttpError } from './stt-error.js';

/**
 * Parse a command template into `[executable, ...args]` without invoking a shell.
 * `{file}`, `{model}`, `{prompt}` and `{language}` stand for the request's own values.
 * Supports single quotes, double quotes, and backslash escapes outside single quotes.
 */
export function parseVoiceSttCommandTemplate(
  template: string,
  replacements: { filePath: string; model?: string; prompt?: string; language?: string },
): { executable: string; args: string[] } {
  const tokens: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaping = false;
  let hasToken = false;

  for (let i = 0; i < template.length; i += 1) {
    const ch = template[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      hasToken = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        escaping = true;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '\\') {
      escaping = true;
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (escaping || quote !== null) {
    throw new VoiceSttHttpError(
      500,
      'VOICE_STT_MISCONFIGURED',
      'Voice transcription command template has an unclosed quote or trailing escape.',
    );
  }
  if (hasToken) tokens.push(current);
  if (tokens.length === 0 || !tokens[0]) {
    throw new VoiceSttHttpError(
      500,
      'VOICE_STT_MISCONFIGURED',
      'FARMSLOT_VOICE_STT_COMMAND is empty.',
    );
  }

  const [executable, ...rawArgs] = tokens;
  let sawFilePlaceholder = false;
  const args = rawArgs.map((arg) => {
    let next = arg;
    if (next.includes('{file}') || next.includes('{input}')) {
      sawFilePlaceholder = true;
      next = next
        .replaceAll('{file}', replacements.filePath)
        .replaceAll('{input}', replacements.filePath);
    }
    if (next.includes('{model}')) {
      if (!replacements.model) {
        throw new VoiceSttHttpError(
          500,
          'VOICE_STT_MISCONFIGURED',
          'FARMSLOT_VOICE_STT_COMMAND references {model} but FARMSLOT_VOICE_STT_MODEL is not set.',
        );
      }
      next = next.replaceAll('{model}', replacements.model);
    }
    // Both are optional in a template: an engine that cannot be biased leaves them out.
    return next
      .replaceAll('{prompt}', () => replacements.prompt ?? '')
      .replaceAll('{language}', () => replacements.language ?? 'auto');
  });

  if (!sawFilePlaceholder) {
    args.push(replacements.filePath);
  }

  return { executable, args };
}
