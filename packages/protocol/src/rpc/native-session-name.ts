/** Maximum length for an operator-assigned friendly native session name. */
export const NATIVE_SESSION_NAME_MAX_LENGTH = 80;

// Rejects C0/C1 control characters including CR, LF, TAB, and DEL.
const NATIVE_SESSION_NAME_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Validate and normalize an operator-assigned native session name.
 * - `null` or exact empty string `''` clears the name (`undefined`).
 * - Rejects non-strings, control characters (newlines/tabs), whitespace-only strings,
 *   and names exceeding {@link NATIVE_SESSION_NAME_MAX_LENGTH} characters.
 */
export function normalizeNativeSessionName(
  value: unknown,
): { ok: true; name: string | undefined } | { ok: false; error: string } {
  if (value === null || value === '') return { ok: true, name: undefined };
  if (typeof value !== 'string') {
    return { ok: false, error: 'Session name must be a string or null' };
  }
  if (NATIVE_SESSION_NAME_CONTROL_RE.test(value)) {
    return {
      ok: false,
      error: 'Session name must be single-line and must not contain control characters',
    };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: 'Session name must not be whitespace-only (pass null or empty string to clear)',
    };
  }
  if (trimmed.length > NATIVE_SESSION_NAME_MAX_LENGTH) {
    return {
      ok: false,
      error: `Session name must be at most ${NATIVE_SESSION_NAME_MAX_LENGTH} characters`,
    };
  }
  return { ok: true, name: trimmed };
}
