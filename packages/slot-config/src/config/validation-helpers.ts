import path from 'node:path';

export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isPlainObject<T extends object>(value: T | null | undefined): value is T {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function assertPlainObject(
  value: unknown,
  field: string,
  projectConfig: string,
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${projectConfig}: ${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function assertObjectWithAllowedKeys(
  value: unknown,
  allowed: readonly string[],
  field: string,
  projectConfig: string,
): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  ) {
    throw new Error(`${projectConfig}: ${field} has unsupported fields or is not an object`);
  }
  return value as Record<string, unknown>;
}

export function validateSafeRelativePath(
  value: string,
  field: string,
  projectConfig: string,
): void {
  if (
    !value.trim() ||
    path.isAbsolute(value) ||
    value.split(/[\\/]/).some((part) => part === '..')
  ) {
    throw new Error(`${projectConfig}: ${field} must be a safe relative path`);
  }
}

export function trimNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}
