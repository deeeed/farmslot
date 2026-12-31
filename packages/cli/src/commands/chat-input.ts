// Message text and numeric options shared by the `farmslot chat` commands.
import { readFileSync } from 'node:fs';

export function parsePositiveIntOption(
  raw: string | undefined,
  name: string,
  fallback: number,
): number {
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw Object.assign(new Error(`${name} must be a positive integer.`), {
      code: 'INVALID_PARAMS',
      userAction: `Pass a positive integer for ${name} (for example, ${name} ${fallback}).`,
    });
  }
  return parsed;
}

export function resolveMessageInput(options: { message?: string; messageFile?: string }): string {
  const hasMessage = options.message !== undefined;
  const hasFile = options.messageFile !== undefined;
  if (hasMessage === hasFile) {
    throw Object.assign(new Error('Supply exactly one of --message or --message-file.'), {
      code: 'INVALID_PARAMS',
      userAction: 'Pass --message "<text>" or --message-file <path>.',
    });
  }
  let text: string;
  if (hasFile) {
    const filePath = options.messageFile!;
    try {
      text = filePath === '-' ? readFileSync(0, 'utf8') : readFileSync(filePath, 'utf8');
    } catch (err) {
      throw Object.assign(
        new Error(
          `Failed to read --message-file '${filePath}': ${err instanceof Error ? err.message : String(err)}`,
        ),
        {
          code: 'INVALID_PARAMS',
          userAction: 'Check that the message file exists and is readable.',
        },
      );
    }
  } else {
    text = options.message!;
  }
  if (!text.trim()) {
    throw Object.assign(new Error('Message text must not be empty.'), {
      code: 'INVALID_PARAMS',
      userAction: 'Provide non-empty text via --message or --message-file.',
    });
  }
  return text;
}
