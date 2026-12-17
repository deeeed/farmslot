/** POSIX shell identifier pattern required for session environment variable names. */
export const NATIVE_SESSION_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Maximum number of explicit environment overrides accepted on a standalone session launch. */
export const NATIVE_SESSION_ENV_MAX_ENTRIES = 128;

/** Maximum length (UTF-16 code units) accepted for any single environment override value. */
export const NATIVE_SESSION_ENV_MAX_VALUE_LENGTH = 16_384;

/**
 * Reserved Farmslot transport, credential, runner-executable, and dynamic-loader variables
 * that standalone session launches may never override.
 */
export const BLOCKED_NATIVE_SESSION_ENV_KEYS: ReadonlySet<string> = new Set([
  // Control-plane / gateway / node credentials
  'FARMSLOT_NODE_TOKEN',
  'FARMSLOT_GATEWAY_TOKEN',
  'FARMSLOT_GATEWAY_PASSWORD',
  // Internal Farmslot host, transport, and worker routing/identity variables
  'FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID',
  'FARMSLOT_NATIVE_EXECUTION_NODE_ID',
  'FARMSLOT_NATIVE_SESSION_ID',
  'FARMSLOT_SIGNAL_ATTEMPT_ID',
  'FARMSLOT_TASK_DIR',
  'FARMSLOT_HARNESS_PROFILE',
  'FARMSLOT_PI_SUBAGENT',
  'FARMSLOT_HOME',
  'FARMSLOT_URL',
  'FARMSLOT_GATEWAY',
  'FARMSLOT_GATEWAY_PROFILE',
  'GW_URL',
  'GATEWAY_URL',
  // Server-derived runner executable overrides
  'FARMSLOT_CLAUDE_ACP_EXECUTABLE',
  'FARMSLOT_AGY_EXECUTABLE',
  'CLAUDE_CODE_EXECUTABLE',
  // Parent runner invocation context and dynamic linker injection variables
  'CLAUDECODE',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FALLBACK_LIBRARY_PATH',
]);

function validateNativeSessionEnvPair(
  key: string,
  value: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  if (!NATIVE_SESSION_ENV_KEY_PATTERN.test(key)) {
    return {
      ok: false,
      error: `Invalid environment variable name '${key}': must match ^[A-Za-z_][A-Za-z0-9_]*$`,
    };
  }
  if (BLOCKED_NATIVE_SESSION_ENV_KEYS.has(key)) {
    return {
      ok: false,
      error: `Environment variable '${key}' is reserved and cannot be overridden`,
    };
  }
  if (typeof value !== 'string') {
    return { ok: false, error: `Environment variable '${key}' value must be a string` };
  }
  if (value.includes('\0')) {
    return {
      ok: false,
      error: `Environment variable '${key}' value must not contain NUL characters`,
    };
  }
  if (value.length > NATIVE_SESSION_ENV_MAX_VALUE_LENGTH) {
    return {
      ok: false,
      error: `Environment variable '${key}' value exceeds maximum length of ${NATIVE_SESSION_ENV_MAX_VALUE_LENGTH} characters`,
    };
  }
  return { ok: true, value };
}

/**
 * Parse a single CLI `KEY=VALUE` environment override entry without echoing raw values in errors.
 */
export function parseNativeSessionEnvEntry(
  entry: string,
): { ok: true; key: string; value: string } | { ok: false; error: string } {
  if (typeof entry !== 'string') {
    return { ok: false, error: 'Invalid environment override: expected KEY=VALUE' };
  }
  const eq = entry.indexOf('=');
  if (eq === -1) {
    return { ok: false, error: 'Invalid environment override: expected KEY=VALUE' };
  }
  const key = entry.slice(0, eq);
  if (!key) {
    return {
      ok: false,
      error: 'Invalid environment override: variable name must not be empty (expected KEY=VALUE)',
    };
  }
  const value = entry.slice(eq + 1);
  const checked = validateNativeSessionEnvPair(key, value);
  if (!checked.ok) return checked;
  return { ok: true, key, value: checked.value };
}

/**
 * Validate and normalize an optional `Record<string, string>` of standalone session environment
 * overrides. Empty maps normalize to `undefined`.
 */
export function normalizeNativeSessionEnv(
  value: unknown,
): { ok: true; env: Record<string, string> | undefined } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, env: undefined };
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'Session env must be a map of KEY -> VALUE strings' };
  }
  const rawEntries = Object.entries(value as Record<string, unknown>);
  if (rawEntries.length === 0) return { ok: true, env: undefined };
  if (rawEntries.length > NATIVE_SESSION_ENV_MAX_ENTRIES) {
    return {
      ok: false,
      error: `Session env supports at most ${NATIVE_SESSION_ENV_MAX_ENTRIES} entries`,
    };
  }
  const normalized: Array<[string, string]> = [];
  for (const [key, entryValue] of rawEntries) {
    const checked = validateNativeSessionEnvPair(key, entryValue);
    if (!checked.ok) return checked;
    normalized.push([key, checked.value]);
  }
  return { ok: true, env: Object.fromEntries(normalized) };
}
