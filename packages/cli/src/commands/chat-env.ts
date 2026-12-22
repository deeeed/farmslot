// chat-env.ts — `--env KEY=VALUE` overrides for `farmslot chat new`.
import { normalizeNativeSessionEnv, parseNativeSessionEnvEntry } from '@farmslot/protocol';

export function collectEnvOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

const CHAT_ENV_USER_ACTION =
  'Pass environment overrides as --env KEY=VALUE with a valid POSIX variable name (repeatable).';

export function parseChatEnvOptions(
  input: readonly string[] | Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (input === undefined) return undefined;
  let candidate: Record<string, string>;
  if (Array.isArray(input)) {
    if (input.length === 0) return undefined;
    const entries = new Map<string, string>();
    for (const raw of input) {
      const parsed = parseNativeSessionEnvEntry(raw);
      if (!parsed.ok) {
        throw Object.assign(new Error(parsed.error), {
          code: 'INVALID_PARAMS',
          userAction: CHAT_ENV_USER_ACTION,
        });
      }
      entries.set(parsed.key, parsed.value);
    }
    candidate = Object.fromEntries(entries);
  } else {
    candidate = input as Record<string, string>;
  }
  const normalized = normalizeNativeSessionEnv(candidate);
  if (!normalized.ok) {
    throw Object.assign(new Error(normalized.error), {
      code: 'INVALID_PARAMS',
      userAction: CHAT_ENV_USER_ACTION,
    });
  }
  return normalized.env;
}
