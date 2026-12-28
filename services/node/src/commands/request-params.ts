// Extract a string param, throwing if missing
export function requireString(params: Record<string, unknown>, key: string): string {
  const val = params[key];
  if (typeof val !== 'string') throw new Error(`Missing required string param: ${key}`);
  return val;
}

/** A file version precondition: a SHA-256 hex string, or null where the path must not exist. */
export function optionalExpectedHash(
  params: Record<string, unknown>,
  absentAllowed: boolean,
): string | null | undefined {
  const value = params.expectedHash;
  if (value === undefined || typeof value === 'string' || (absentAllowed && value === null))
    return value;
  throw new Error(
    absentAllowed ? 'expectedHash must be a string or null' : 'expectedHash must be a string',
  );
}

export function requireNumber(params: Record<string, unknown>, key: string): number {
  const val = params[key];
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new Error(`Missing required number param: ${key}`);
  }
  return val;
}
