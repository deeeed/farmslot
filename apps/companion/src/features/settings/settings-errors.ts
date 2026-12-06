export function formatSettingsError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
